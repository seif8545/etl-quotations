"""
Email rates scanner.

Reads every folder of the mailboxes in .env over IMAP (read-only: folders are opened
read-only and bodies fetched with BODY.PEEK, so nothing is marked read, moved or deleted),
keeps messages that mention a price, asks Claude to pull out each rate, and writes the
rows to Supabase (tables email_rate_scans / email_rates). Each Message-ID is processed
once, so re-running only picks up new mail and forwarded copies in gm + gm1 count once.

  python scan.py --count        # no API calls: how many messages / how many mention a price
  python scan.py --limit 20     # extract from the first 20 price emails (trial run)
  python scan.py                # everything not yet scanned
"""
import argparse, base64, email, hashlib, html, imaplib, io, json, re, sys, time, zipfile
import threading, urllib.parse, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
from email.header import decode_header, make_header
from email.utils import parsedate_to_datetime, getaddresses
from pathlib import Path

import anthropic

HERE = Path(__file__).parent

def load_env():
    env = {}
    for line in (HERE / ".env").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip()
    return env

ENV = load_env()
MODEL = ENV.get("MODEL", "claude-opus-5-5")
MAX_PDF_BYTES = 20 * 1024 * 1024   # API request limit is 32 MB; base64 adds a third

# ---------- price detection (cheap, local) ----------
CUR = ("(?:\\$|\u20ac|\u00a3|usd|us\\$|eur|euros?|gbp|egp|l\\.e\\.?|le|dollars?|"
       "\u062c\u0646\u064a\u0647|\u062c\\.\u0645|\u062f\u0648\u0644\u0627\u0631|\u064a\u0648\u0631\u0648)")  # $ € £ ... جنيه ج.م دولار يورو
PRICE_RE = re.compile(rf"(?i)(?:{CUR}\s?\d[\d,.]*|\d[\d,.]*\s?{CUR}(?![a-z]))")
RATE_WORDS = re.compile(r"(?i)\b(rates?|price|tariff|contract|offer|quotation|quote|allotment)\b")

def mentions_price(text, subject, attach_names):
    if PRICE_RE.search(text) or PRICE_RE.search(subject):
        return True
    # rate sheets often only say "rates" and put the figures in the attachment
    return bool(attach_names) and bool(RATE_WORDS.search(subject + " " + " ".join(attach_names)))

# ---------- MIME helpers ----------
def dh(v):
    try:
        return str(make_header(decode_header(v or "")))
    except Exception:
        return v or ""

def html_to_text(s):
    s = re.sub(r"(?is)<(script|style).*?</\1>", " ", s)
    s = re.sub(r"(?i)<br\s*/?>|</p>|</tr>|</div>", "\n", s)
    s = re.sub(r"(?i)</t[dh]>", " | ", s)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s)
    return re.sub(r"[ \t\r\f\v]+", " ", re.sub(r"\n\s*\n+", "\n\n", s)).strip()

def xlsx_text(data):
    import openpyxl
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    out = []
    for ws in wb.worksheets:
        out.append(f"## Sheet: {ws.title}")
        for row in ws.iter_rows(values_only=True):
            cells = ["" if c is None else str(c) for c in row]
            if any(cells):
                out.append(" | ".join(cells).rstrip(" |"))
    return "\n".join(out)

def docx_text(data):
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        xml = z.read("word/document.xml").decode("utf-8", "ignore")
    xml = re.sub(r"</w:p>", "\n", xml)
    xml = re.sub(r"</w:tc>", " | ", xml)
    return html.unescape(re.sub(r"<[^>]+>", "", xml))

def parse_message(raw):
    msg = email.message_from_bytes(raw)
    body_plain, body_html, attachments = [], [], []
    for part in msg.walk():
        if part.is_multipart():
            continue
        ctype = part.get_content_type()
        fname = dh(part.get_filename() or "")
        payload = part.get_payload(decode=True) or b""
        if fname or part.get_content_disposition() == "attachment":
            attachments.append((fname or "attachment", ctype, payload))
        elif ctype == "text/plain":
            body_plain.append(payload.decode(part.get_content_charset() or "utf-8", "ignore"))
        elif ctype == "text/html":
            body_html.append(html_to_text(payload.decode(part.get_content_charset() or "utf-8", "ignore")))
    body = "\n".join(body_plain) if body_plain else "\n".join(body_html)
    try:
        date = parsedate_to_datetime(msg["Date"]).isoformat()
    except Exception:
        date = None
    frm = getaddresses([dh(msg.get("From"))])
    from_name, from_addr = frm[0] if frm else ("", "")
    to = ", ".join(a for _, a in getaddresses([dh(msg.get("To")), dh(msg.get("Cc"))]) if a)
    subject = dh(msg.get("Subject"))
    mid = (msg.get("Message-ID") or "").strip()
    if not mid:
        mid = "nomid-" + hashlib.sha1(f"{date}|{from_addr}|{subject}".encode()).hexdigest()
    return dict(message_id=mid, email_date=date, from_name=from_name, from_addr=from_addr.lower(),
                to_addrs=to, subject=subject, body=body, attachments=attachments)

def attachment_blocks(attachments):
    """Turn attachments into Claude content blocks; returns (blocks, names, all_text, skipped)."""
    blocks, names, texts, skipped = [], [], [], []
    for fname, ctype, data in attachments:
        low = fname.lower()
        try:
            if low.endswith(".pdf") or ctype == "application/pdf":
                if len(data) > MAX_PDF_BYTES:
                    skipped.append(f"{fname} (too large: {len(data)//1048576} MB)")
                    continue
                blocks.append({"type": "text", "text": f"Attachment: {fname}"})
                blocks.append({"type": "document", "title": fname, "source": {
                    "type": "base64", "media_type": "application/pdf",
                    "data": base64.b64encode(data).decode()}})
                names.append(fname)
            elif low.endswith((".xlsx", ".xlsm")):
                t = xlsx_text(data); texts.append(t); names.append(fname)
                blocks.append({"type": "text", "text": f"Attachment: {fname}\n{t}"})
            elif low.endswith(".docx"):
                t = docx_text(data); texts.append(t); names.append(fname)
                blocks.append({"type": "text", "text": f"Attachment: {fname}\n{t}"})
            elif low.endswith((".csv", ".txt")):
                t = data.decode("utf-8", "ignore"); texts.append(t); names.append(fname)
                blocks.append({"type": "text", "text": f"Attachment: {fname}\n{t}"})
            # images, .xls, zips etc. are not read
        except Exception as e:
            skipped.append(f"{fname} (unreadable: {e})")
    return blocks, names, "\n".join(texts), skipped

# ---------- Claude extraction ----------
ROW_PROPS = {
    "source":      {"type": "string", "description": "'body' or the attachment filename the figure came from"},
    "kind":        {"type": "string", "enum": ["supplier_rate", "client_request", "our_quote", "other"],
                    "description": "supplier_rate = a hotel/cruise/supplier quoting Egypt Top Light; client_request = a client asking for a price (may have no price); our_quote = Egypt Top Light quoting a client; other = anything else with a price"},
    "category":    {"type": "string", "enum": ["hotel", "cruise", "transfer", "tour", "flight", "package", "other"]},
    "supplier":    {"type": ["string", "null"], "description": "hotel, ship or company name"},
    "location":    {"type": ["string", "null"]},
    "room_type":   {"type": ["string", "null"], "description": "room or cabin type, e.g. Double Sea View, Single, Suite"},
    "meal_plan":   {"type": ["string", "null"], "description": "BB, HB, FB, AI, RO, or as written"},
    "price":       {"type": ["number", "null"]},
    "currency":    {"type": ["string", "null"], "description": "ISO code: USD, EUR, GBP, EGP"},
    "price_basis": {"type": ["string", "null"], "description": "e.g. per person per night, per room per night, per person total, total"},
    "pax":         {"type": ["integer", "null"], "description": "number of people the price or request is for"},
    "adults":      {"type": ["integer", "null"]},
    "children":    {"type": ["integer", "null"]},
    "rooms":       {"type": ["integer", "null"]},
    "nights":      {"type": ["integer", "null"]},
    "date_from":   {"type": ["string", "null"], "description": "YYYY-MM-DD; stay/sailing/validity start"},
    "date_to":     {"type": ["string", "null"], "description": "YYYY-MM-DD"},
    "dates_text":  {"type": ["string", "null"], "description": "the dates as written when not exact (e.g. 'Winter 26/27', 'Christmas')"},
    "notes":       {"type": ["string", "null"], "description": "supplements, conditions, child policy, etc. - short"},
    "quote":       {"type": ["string", "null"], "description": "the short excerpt (max ~200 chars) the figure was read from"},
}
SCHEMA = {
    "type": "object",
    "properties": {
        "is_spam": {"type": "boolean", "description": "true for spam, phishing, newsletters/marketing blasts, invoices from unrelated vendors, bank/utility notices"},
        "rows": {"type": "array", "items": {
            "type": "object", "properties": ROW_PROPS,
            "required": list(ROW_PROPS), "additionalProperties": False}},
    },
    "required": ["is_spam", "rows"],
    "additionalProperties": False,
}
SYSTEM = """You extract travel prices from the email of Egypt Top Light Travel, an inbound tour operator / DMC in Egypt. Its own addresses end in @egypttoplight.net.

Return one row per distinct price: each room type, meal plan, season or date range, pax tier, cabin or service gets its own row. A rate sheet with a season-by-room grid becomes one row per cell. Also return a row for a client's request that names dates, pax or room needs even if it has no price (price null), with kind client_request.

Read the new part of the message and anything forwarded in it. Skip prices that only appear in quoted reply history (below lines like "On ... wrote:" or "From: ... Sent: ..."); those emails are processed separately.

Copy figures exactly; never compute or guess a number. Leave a field null when the email does not say it. Dates as YYYY-MM-DD; if the year is not stated, infer it from the email date only when it is unambiguous, otherwise put the wording in dates_text.

If the email is spam, phishing, a newsletter or marketing blast, or unrelated to travel, set is_spam true and return no rows. Return no rows when the email has no travel prices or requests."""

def extract(client, m, folder, mailbox, att_blocks, skipped):
    header = (f"Mailbox: {mailbox} / {folder}\nDate: {m['email_date']}\nFrom: {m['from_name']} <{m['from_addr']}>\n"
              f"To/Cc: {m['to_addrs']}\nSubject: {m['subject']}\n"
              + (f"Attachments not read: {', '.join(skipped)}\n" if skipped else "")
              + f"\n--- Body ---\n{m['body']}")
    content = [{"type": "text", "text": header}] + att_blocks
    with client.beta.messages.stream(
        model=MODEL,
        max_tokens=64000,
        betas=["server-side-fallback-2026-07-01"],
        fallbacks="default",
        system=SYSTEM,
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        messages=[{"role": "user", "content": content}],
    ) as stream:
        resp = stream.get_final_message()
    if resp.stop_reason == "refusal":
        raise RuntimeError(f"refused: {resp.stop_details}")
    if resp.stop_reason == "max_tokens":
        raise RuntimeError("output hit max_tokens")
    text = next(b.text for b in resp.content if b.type == "text")
    return json.loads(text), resp.usage

# ---------- Supabase ----------
def sb(method, path, body=None, prefer=None):
    url = ENV["SUPABASE_URL"].rstrip("/") + "/rest/v1/" + path
    key = ENV["SUPABASE_SERVICE_KEY"]
    req = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode())
    req.add_header("apikey", key); req.add_header("Authorization", f"Bearer {key}")
    req.add_header("Content-Type", "application/json")
    if prefer: req.add_header("Prefer", prefer)
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
        return json.loads(data) if data else None

def known_ids():
    ids, start = set(), 0
    while True:
        rows = sb("GET", f"email_rate_scans?select=message_id&order=message_id&offset={start}&limit=1000")
        ids.update(r["message_id"] for r in rows)
        if len(rows) < 1000: return ids
        start += 1000

def save(m, mailbox, folder, status, rows=(), error=None):
    sb("POST", "email_rate_scans?on_conflict=message_id", [{
        "message_id": m["message_id"], "mailbox": mailbox, "folder": folder, "email_date": m["email_date"],
        "from_addr": m["from_addr"], "subject": m["subject"][:500], "status": status,
        "rows_found": len(rows), "error": error}], prefer="resolution=merge-duplicates")
    sb("DELETE", "email_rates?message_id=eq." + urllib.parse.quote(m["message_id"], safe=""))
    if rows:
        base = {k: m[k] for k in ("message_id", "email_date", "from_name", "from_addr", "to_addrs")}
        base.update(mailbox=mailbox, folder=folder, subject=m["subject"][:500])
        out = []
        for r in rows:
            r = {**base, **r}
            for d in ("date_from", "date_to"):
                if r[d] and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", r[d]):
                    r["dates_text"] = " ".join(x for x in (r["dates_text"], r[d]) if x); r[d] = None
            out.append(r)
        sb("POST", "email_rates", out)

# ---------- IMAP ----------
def folders(imap):
    typ, data = imap.list()
    out = []
    for line in data:
        line = line.decode()
        if "\\Noselect" in line: continue
        m = re.match(r'\((.*?)\) "(.*?)" (.*)', line)
        out.append(m.group(3).strip().strip('"'))
    return out

def iter_messages(imap, folder, skip_ids):
    typ, _ = imap.select(f'"{folder}"', readonly=True)
    if typ != "OK": return
    typ, data = imap.uid("search", None, "ALL")
    uids = data[0].split()
    for i in range(0, len(uids), 200):
        chunk = b",".join(uids[i:i + 200])
        typ, hdrs = imap.uid("fetch", chunk, "(BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)])")
        for item in hdrs:
            if not isinstance(item, tuple): continue
            uid = re.search(rb"UID (\d+)", item[0]).group(1)
            mid = email.message_from_bytes(item[1]).get("Message-ID", "").strip()
            if mid and mid in skip_ids: continue
            typ, full = imap.uid("fetch", uid, "(BODY.PEEK[])")
            raw = next((p[1] for p in full if isinstance(p, tuple)), None)
            if raw: yield raw

def main():
    for f in (sys.stdout, sys.stderr):  # Windows console: Arabic subjects would crash print()
        f.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--count", action="store_true", help="count only, no API calls, nothing saved")
    ap.add_argument("--limit", type=int, default=0, help="stop after this many price emails")
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()

    accounts = [a.split(":", 1) for a in ENV["MAILBOXES"].split(",")]
    skip = set() if args.count else known_ids()
    client = None if args.count else anthropic.Anthropic(**({"api_key": ENV["ANTHROPIC_API_KEY"]} if ENV.get("ANTHROPIC_API_KEY") else {}))
    stats = dict(seen=0, priced=0, done=0, rows=0, errors=0, in_tok=0, out_tok=0)
    pool = ThreadPoolExecutor(args.workers)
    futures, seen_now = [], set()
    inflight = threading.BoundedSemaphore(args.workers * 2)  # caps PDFs held in memory

    def work(m, mailbox, folder, blocks, skipped):
        try:
            result, usage = extract(client, m, folder, mailbox, blocks, skipped)
            rows = [] if result["is_spam"] else result["rows"]
            save(m, mailbox, folder, "extracted", rows, error="; ".join(skipped) or None)
            stats["done"] += 1; stats["rows"] += len(rows)
            stats["in_tok"] += usage.input_tokens; stats["out_tok"] += usage.output_tokens
            print(f"  {len(rows):3d} rows  {m['email_date'] or '':.10}  {m['from_addr'][:30]:30}  {m['subject'][:60]}")
        except Exception as e:
            stats["errors"] += 1
            print(f"  ERROR {m['subject'][:60]}: {e}", file=sys.stderr)
            try: save(m, mailbox, folder, "error", error=str(e)[:1000])
            except Exception: pass
        finally:
            inflight.release()

    for user, password in accounts:
        mailbox = user.split("@")[0]
        imap = imaplib.IMAP4_SSL(ENV.get("IMAP_HOST", "business59.web-hosting.com"), int(ENV.get("IMAP_PORT", "993")))
        imap.login(user, password)
        for folder in folders(imap):
            n_before = stats["seen"]
            for raw in iter_messages(imap, folder, skip | seen_now):
                m = parse_message(raw)
                if m["message_id"] in skip or m["message_id"] in seen_now: continue
                seen_now.add(m["message_id"]); stats["seen"] += 1
                blocks, names, att_text, skipped = attachment_blocks(m["attachments"])
                if not mentions_price(m["body"] + "\n" + att_text, m["subject"], names):
                    if not args.count: save(m, mailbox, folder, "no_price")
                    continue
                stats["priced"] += 1
                if not args.count:
                    inflight.acquire()
                    futures.append(pool.submit(work, m, mailbox, folder, blocks, skipped))
                if args.limit and stats["priced"] >= args.limit: break
            print(f"{mailbox}/{folder}: {stats['seen'] - n_before} new messages")
            if args.limit and stats["priced"] >= args.limit: break
        imap.logout()
        if args.limit and stats["priced"] >= args.limit: break

    for f in futures: f.result()
    pool.shutdown()
    print(f"\nNew messages: {stats['seen']}  mention a price: {stats['priced']}")
    if not args.count:
        print(f"Extracted: {stats['done']}  rows: {stats['rows']}  errors: {stats['errors']}  "
              f"tokens in/out: {stats['in_tok']:,}/{stats['out_tok']:,}")

if __name__ == "__main__":
    main()
