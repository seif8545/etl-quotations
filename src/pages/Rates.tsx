import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'

/** One price (or priced request) read from an email. */
interface RateRow {
  id: number
  message_id: string
  mailbox: string
  folder: string
  email_date: string | null
  from_addr: string | null
  from_name: string | null
  subject: string | null
  source: string | null
  kind: string | null
  category: string | null
  supplier: string | null
  location: string | null
  room_type: string | null
  meal_plan: string | null
  price: number | null
  currency: string | null
  price_basis: string | null
  pax: number | null
  adults: number | null
  children: number | null
  rooms: number | null
  nights: number | null
  date_from: string | null
  date_to: string | null
  dates_text: string | null
  notes: string | null
  quote: string | null
}

/** One card: every rate for the same hotel (or the same quote/request email thread). */
interface Card { key: string; title: string; sub: string; rows: RateRow[] }

const KINDS: [string, string][] = [
  ['supplier_rate', 'Supplier rates'], ['our_quote', 'Our quotes'], ['client_request', 'Client requests'], ['other', 'Other'],
]
const CATEGORIES: [string, string][] = [
  ['hotel', 'Hotels'], ['cruise', 'Nile cruises'], ['package', 'Packages'], ['transfer', 'Transfers'],
  ['tour', 'Tours'], ['flight', 'Flights'], ['other', 'Other'],
]

/** First match wins, so places outside Egypt and multi-city trips come before the cities. */
const AREAS: [string, RegExp][] = [
  ['Outside Egypt', /istanbul|santorini|amman|jordan|dubai|sharjah|london|antalya|international/i],
  ['Multi-city trips', /[+,]/],
  ['Sharm El Sheikh', /sharm/i],
  ['Marsa Alam', /marsa alam/i],
  ['Hurghada & Red Sea', /hurghada|makadi|sahl hasheesh|soma|gouna|safaga|red sea/i],
  ['Cairo & Giza', /cairo|giza|october|badr|ramadan|new capital|saqqara/i],
  ['Luxor & Aswan', /luxor|aswan|abu simbel|nagaa|qena|asyut|nasser|nile/i],
  ['Alexandria & North Coast', /alexandria|matrouh/i],
  ['Dahab & Sinai', /dahab|ras sudr|taba|nuweiba/i],
  ['Canal & Delta', /port said|port fouad|sokhna|ismailia|mansoura|mansura/i],
  ['Oases & desert', /siwa|kharga|bahariya|fayoum/i],
]
const AREA_ORDER = [
  'Sharm El Sheikh', 'Hurghada & Red Sea', 'Marsa Alam', 'Cairo & Giza', 'Luxor & Aswan', 'Alexandria & North Coast',
  'Dahab & Sinai', 'Canal & Delta', 'Oases & desert', 'Multi-city trips', 'Outside Egypt', 'Elsewhere', 'Area not given',
]
const NO_DATES = 'Dates not given'

/** Supabase caps a select at 1000 rows, so read the table in pages. */
async function loadAll(): Promise<RateRow[]> {
  const out: RateRow[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('email_rates').select('*')
      .order('email_date', { ascending: false, nullsFirst: false }).order('id').range(from, from + 999)
    if (error) throw error
    out.push(...(data as RateRow[]))
    if (!data || data.length < 1000) return out
  }
}

const now = new Date()
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

const fmt = (iso: string, opts: Intl.DateTimeFormatOptions) =>
  new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts })
const shortDay = (iso: string) => fmt(iso.slice(0, 10), { day: 'numeric', month: 'short', year: 'numeric' })
const monthName = (ym: string) => fmt(ym + '-01', { month: 'long', year: 'numeric' })

const start = (r: RateRow) => r.date_from ?? r.date_to
const end = (r: RateRow) => r.date_to ?? r.date_from

function period(r: RateRow): string {
  const a = start(r), b = end(r)
  if (!a || !b) return r.dates_text || NO_DATES
  if (a === b) return shortDay(a)
  const sameYear = a.slice(0, 4) === b.slice(0, 4)
  return `${sameYear ? fmt(a, { day: 'numeric', month: 'short' }) : shortDay(a)} – ${shortDay(b)}`
}

/** Every month a rate covers, as YYYY-MM. */
function months(r: RateRow): string[] {
  const a = start(r), b = end(r)
  if (!a || !b) return []
  const out: string[] = []
  let [y, m] = a.split('-').map(Number)
  for (let ym = a.slice(0, 7); ym <= b.slice(0, 7);) {
    out.push(ym)
    if (++m > 12) { m = 1; y++ }
    ym = `${y}-${String(m).padStart(2, '0')}`
  }
  return out
}

const words = (s: string) => s.toLowerCase().replace(/\b(resort|hotel|the)\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const thread = (s: string) => s.replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, '').trim()

function areaOf(r: RateRow, known: Map<string, string>): string {
  const loc = r.location ?? (r.supplier ? known.get(words(r.supplier)) : undefined)
  if (!loc) return 'Area not given'
  return AREAS.find(([, re]) => re.test(loc))?.[0] ?? 'Elsewhere'
}

function toCards(rows: RateRow[], known: Map<string, string>): Card[] {
  const cards = new Map<string, Card>()
  for (const r of rows) {
    // Our own quotes all carry our name, and requests have no hotel, so those are filed by email subject.
    const bySubject = r.kind === 'our_quote' || r.kind === 'client_request' || !r.supplier
    const title = (bySubject ? thread(r.subject ?? '') : r.supplier) || r.from_name || r.from_addr || 'Unknown'
    const key = (bySubject ? 's:' + title.toLowerCase() : words(title)) + '|' + areaOf(r, known)
    const card = cards.get(key)
    if (card) card.rows.push(r)
    else cards.set(key, { key, title, sub: (bySubject ? r.supplier || r.from_name : r.location) ?? '', rows: [r] })
  }
  return [...cards.values()].sort((a, b) => a.title.localeCompare(b.title))
}

const money = (r: RateRow) => (r.price != null ? `${Number(r.price).toLocaleString()} ${r.currency ?? ''}` : 'No price')
const byPrice = (a: RateRow, b: RateRow) => Number(a.price) - Number(b.price)

/** Lowest price in the card's most common currency + basis: 65 per person and 120 per room don't compare. */
function lowest(rows: RateRow[]): RateRow | undefined {
  const groups = new Map<string, RateRow[]>()
  for (const r of rows) {
    if (r.price == null || /supplement/i.test(r.room_type ?? '')) continue
    const k = `${r.currency}|${r.price_basis}`
    groups.set(k, [...(groups.get(k) ?? []), r])
  }
  return [...groups.values()].sort((a, b) => b.length - a.length)[0]?.sort(byPrice)[0]
}

/** Rates split by travel period, soonest first, undated last; newest email first inside each. */
function periods(rows: RateRow[]): [string, RateRow[]][] {
  const sorted = [...rows].sort((a, b) =>
    (start(a) ?? '9').localeCompare(start(b) ?? '9') || (end(a) ?? '9').localeCompare(end(b) ?? '9') ||
    (b.email_date ?? '').localeCompare(a.email_date ?? ''))
  const out = new Map<string, RateRow[]>()
  for (const r of sorted) out.set(period(r), [...(out.get(period(r)) ?? []), r])
  return [...out]
}

function people(r: RateRow): string {
  const parts: string[] = []
  if (r.pax != null) parts.push(`${r.pax} pax`)
  else if (r.adults != null) parts.push(`${r.adults} adults`)
  if (r.children) parts.push(`${r.children} children`)
  if (r.rooms != null) parts.push(`${r.rooms} rooms`)
  if (r.nights != null) parts.push(`${r.nights} night${r.nights === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

function RateCard({ card, open }: { card: Card; open: () => void }) {
  const low = lowest(card.rows)
  const spans = periods(card.rows)
  return (
    <button className="rt-card" onClick={open}>
      <span className="rt-title">{card.title}</span>
      <span className="muted small">{card.sub}</span>
      <span className="rt-price">
        {low ? <>{card.rows.length > 1 && <small>from </small>}{money(low)}</> : 'No price'}
        {low && <small className="rt-basis">{low.price_basis}</small>}
      </span>
      <span className="rt-spans">
        {spans.slice(0, 3).map(([label, rows]) => {
          const p = lowest(rows)
          return (
            <span key={label}>
              <span>{label}</span>
              <b>{p ? money(p) : ''}{p && p.price_basis !== low?.price_basis && <small className="rt-basis muted">{p.price_basis}</small>}</b>
            </span>
          )
        })}
      </span>
      <span className="rt-more">
        {spans.length > 3 ? `+${spans.length - 3} more dates · ` : ''}
        {card.rows.length} rate{card.rows.length === 1 ? '' : 's'}
      </span>
    </button>
  )
}

function Details({ card, close }: { card: Card; close: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])
  return (
    <div className="rt-overlay" onClick={close}>
      <aside className="rt-panel" role="dialog" aria-modal="true" aria-label={card.title} onClick={(e) => e.stopPropagation()}>
        <header>
          <div><h3>{card.title}</h3><span className="muted small">{card.sub}</span></div>
          <button autoFocus onClick={close}>Close</button>
        </header>
        {periods(card.rows).map(([label, rows]) => (
          <section key={label}>
            <h4>{label}</h4>
            {rows.map((r) => (
              <div className="rt-rate" key={r.id}>
                <div className="rt-line">
                  <div>
                    <b>{r.room_type || 'Room not given'}</b>
                    {r.meal_plan && <span className="rt-meal">{r.meal_plan}</span>}
                    <div className="muted small">{people(r)}</div>
                  </div>
                  <div className="rt-amount">{money(r)}<div className="muted small">{r.price_basis}</div></div>
                </div>
                {r.notes && <p>{r.notes}</p>}
                {r.quote && <p>“{r.quote}”</p>}
                <details className="small muted">
                  <summary>Email from {r.from_name || r.from_addr}{r.email_date ? `, ${shortDay(r.email_date)}` : ''}</summary>
                  <div>{r.subject}</div>
                  <div>{r.from_addr} · in {r.mailbox} / {r.folder}{r.source && r.source !== 'body' ? ` · attachment: ${r.source}` : ''}</div>
                </details>
              </div>
            ))}
          </section>
        ))}
      </aside>
    </div>
  )
}

export default function Rates() {
  const [rows, setRows] = useState<RateRow[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [kind, setKind] = useState('supplier_rate')
  const [category, setCategory] = useState('hotel')
  const [when, setWhen] = useState('upcoming')
  const [month, setMonth] = useState('')
  const [area, setArea] = useState('')
  const [groupBy, setGroupBy] = useState<'area' | 'month'>('area')
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  const [open, setOpen] = useState<Card | null>(null)

  useEffect(() => {
    loadAll().then(setRows).catch((e) => setError(e.message)).finally(() => setLoading(false))
  }, [])

  /** Some emails name the hotel but not the town; borrow it from another email about that hotel. */
  const known = useMemo(() => {
    const m = new Map<string, string>()
    for (const r of rows) if (r.supplier && r.location) m.set(words(r.supplier), r.location)
    return m
  }, [rows])

  // Filters narrow in the order they appear on the page, so each one's counts reflect those above it.
  const searched = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((r) => {
      const last = end(r)
      const past = !!last && last < today
      return (when === 'all' || past === (when === 'past')) &&
        (!q || [r.supplier, r.location, areaOf(r, known), r.room_type, r.from_addr, r.from_name, r.subject, r.notes, r.dates_text]
          .some((v) => v?.toLowerCase().includes(q)))
    })
  }, [rows, search, when, known])
  const ofKind = searched.filter((r) => (r.kind ?? 'other') === kind)
  const cats = CATEGORIES.map(([k, l]) => [k, l, ofKind.filter((r) => (r.category ?? 'other') === k).length] as const).filter(([, , n]) => n)
  const cat = category && cats.some(([k]) => k === category) ? category : ''
  const ofCat = ofKind.filter((r) => !cat || (r.category ?? 'other') === cat)

  const inView = (ym: string) => when !== 'upcoming' || ym >= today.slice(0, 7)
  const monthList = [...new Set(ofCat.flatMap(months))].filter(inView).sort()
  const mon = monthList.includes(month) ? month : ''
  const ofMonth = ofCat.filter((r) => !mon || months(r).includes(mon))

  const areaCount = new Map<string, number>()
  for (const r of ofMonth) { const a = areaOf(r, known); areaCount.set(a, (areaCount.get(a) ?? 0) + 1) }
  const areas = AREA_ORDER.filter((a) => areaCount.has(a))
  const ar = areas.includes(area) ? area : ''
  const shown = ofMonth.filter((r) => !ar || areaOf(r, known) === ar)

  const sections: [string, Card[]][] = (groupBy === 'area'
    ? areas.map((a) => [a, shown.filter((r) => areaOf(r, known) === a)] as [string, RateRow[]])
    : [
        ...(mon ? [mon] : monthList).map((ym) => [monthName(ym), shown.filter((r) => months(r).includes(ym))] as [string, RateRow[]]),
        [NO_DATES, shown.filter((r) => !start(r))] as [string, RateRow[]],
      ]
  ).filter(([, rs]) => rs.length).map(([name, rs]) => [name, toCards(rs, known)])

  /** By month the same cards repeat, so only the first month starts open. */
  const isClosed = (name: string, i: number) => closed[groupBy + name] ?? (groupBy === 'month' && i > 0)

  return (
    <div className="admin">
      <div className="card rt-filters">
        <div className="rt-row">
          <h3>Rates <span className="muted small">{shown.length} of {rows.length}</span></h3>
          <input type="search" aria-label="Search rates" placeholder="Search hotel, area, room, sender…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <div className="steps">
          {KINDS.map(([k, l]) => (
            <button key={k} className={kind === k ? 'active' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {l} ({searched.filter((r) => (r.kind ?? 'other') === k).length})
            </button>
          ))}
        </div>
        <div className="rt-row">
          <label>Type
            <select value={cat} onChange={(e) => setCategory(e.target.value)}>
              <option value="">All types</option>
              {cats.map(([k, l, n]) => <option key={k} value={k}>{l} ({n})</option>)}
            </select>
          </label>
          <label>Travel dates
            <select value={when} onChange={(e) => setWhen(e.target.value)}>
              <option value="upcoming">Upcoming</option><option value="past">Past</option><option value="all">All dates</option>
            </select>
          </label>
          <label>Month
            <select value={mon} onChange={(e) => setMonth(e.target.value)}>
              <option value="">Any month</option>
              {monthList.map((ym) => <option key={ym} value={ym}>{monthName(ym)}</option>)}
            </select>
          </label>
          <label>Area
            <select value={ar} onChange={(e) => setArea(e.target.value)}>
              <option value="">All areas</option>
              {areas.map((a) => <option key={a} value={a}>{a} ({areaCount.get(a)})</option>)}
            </select>
          </label>
          <label>Divide by
            <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as 'area' | 'month')}>
              <option value="area">Area</option><option value="month">Month</option>
            </select>
          </label>
        </div>
      </div>

      {error && <div className="error">{error}</div>}
      {loading && <p className="muted">Loading…</p>}
      {!loading && !error && !sections.length && <p className="muted">No rates match these filters.</p>}

      {sections.map(([name, cards], i) => (
        <section key={name}>
          <button className="rt-section" aria-expanded={!isClosed(name, i)}
            onClick={() => setClosed({ ...closed, [groupBy + name]: !isClosed(name, i) })}>
            <span>{isClosed(name, i) ? '▸' : '▾'} {name}</span>
            <span className="muted small">{cards.length} {cat === 'hotel' && kind === 'supplier_rate' ? 'hotel' : 'card'}{cards.length === 1 ? '' : 's'}</span>
          </button>
          {!isClosed(name, i) && (
            <div className="rt-grid">
              {cards.map((c) => <RateCard key={c.key} card={c} open={() => setOpen(c)} />)}
            </div>
          )}
        </section>
      ))}
      {open && <Details card={open} close={() => setOpen(null)} />}
    </div>
  )
}
