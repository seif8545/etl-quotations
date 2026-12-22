import { useEffect, useMemo, useState } from 'react'
import { supabase } from '../lib/supabase'

/** One price (or priced request) read from an email by scripts/email-rates/scan.py. */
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

const KIND_LABEL: Record<string, string> = {
  supplier_rate: 'Supplier rate', client_request: 'Client request', our_quote: 'Our quote', other: 'Other',
}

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

const day = (s: string | null) => (s ? s.slice(0, 10) : '')

function dates(r: RateRow): string {
  if (r.date_from || r.date_to) return [day(r.date_from), day(r.date_to)].filter(Boolean).join(' → ')
  return r.dates_text ?? ''
}

function pax(r: RateRow): string {
  const parts: string[] = []
  if (r.pax != null) parts.push(`${r.pax} pax`)
  else if (r.adults != null) parts.push(`${r.adults} ad`)
  if (r.children) parts.push(`${r.children} ch`)
  if (r.rooms != null) parts.push(`${r.rooms} rm`)
  return parts.join(' · ')
}

export default function Rates() {
  const [rows, setRows] = useState<RateRow[]>([])
  const [scanned, setScanned] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [kind, setKind] = useState('all')
  const [category, setCategory] = useState('all')
  const [open, setOpen] = useState<number | null>(null)

  useEffect(() => {
    loadAll().then(setRows).catch((e) => setError(e.message)).finally(() => setLoading(false))
    supabase.from('email_rate_scans').select('*', { count: 'exact', head: true })
      .then(({ count }) => setScanned(count ?? null))
  }, [])

  const categories = useMemo(() => [...new Set(rows.map((r) => r.category ?? 'other'))].sort(), [rows])

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((r) =>
      (kind === 'all' || r.kind === kind) &&
      (category === 'all' || (r.category ?? 'other') === category) &&
      (!q || [r.supplier, r.location, r.room_type, r.from_addr, r.from_name, r.subject, r.notes, r.dates_text]
        .some((v) => v?.toLowerCase().includes(q))))
  }, [rows, search, kind, category])

  return (
    <div className="admin">
      <div className="card admin-table">
        <div className="table-head">
          <h3>
            Rates from email <span className="muted small">
              ({shown.length}{shown.length !== rows.length ? ` of ${rows.length}` : ''}
              {scanned != null ? ` · ${scanned} emails scanned` : ''})
            </span>
          </h3>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="all">All kinds</option>
            {Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="all">All categories</option>
            {categories.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input placeholder="Hotel, sender, room…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        {error && <div className="error">{error}</div>}
        {loading ? <p className="muted">Loading…</p> : (
          <div className="table-scroll">
            <table className="grid-table" style={{ maxWidth: 'none' }}>
              <thead>
                <tr>
                  <th>Email date</th><th>Kind</th><th>Hotel / cruise</th><th>Room</th><th>Meals</th>
                  <th>Price</th><th>Pax</th><th>Dates</th><th>Nights</th><th>Source email</th>
                </tr>
              </thead>
              <tbody>
                {shown.flatMap((r) => {
                  const main = (
                    <tr key={r.id} onClick={() => setOpen(open === r.id ? null : r.id)} style={{ cursor: 'pointer' }}>
                      <td>{day(r.email_date)}</td>
                      <td>{KIND_LABEL[r.kind ?? 'other'] ?? r.kind}<div className="muted small">{r.category}</div></td>
                      <td><b>{r.supplier}</b><div className="muted small">{r.location}</div></td>
                      <td>{r.room_type}</td>
                      <td>{r.meal_plan}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {r.price != null ? `${r.price.toLocaleString()} ${r.currency ?? ''}` : ''}
                        <div className="muted small">{r.price_basis}</div>
                      </td>
                      <td>{pax(r)}</td>
                      <td>{dates(r)}</td>
                      <td>{r.nights ?? ''}</td>
                      <td>
                        {r.from_name || r.from_addr}
                        <div className="muted small">{r.subject}</div>
                      </td>
                    </tr>
                  )
                  if (open !== r.id) return [main]
                  return [main, (
                    <tr key={r.id + '-d'}>
                      <td colSpan={10} className="small">
                        {r.quote && <p><b>Excerpt:</b> “{r.quote}”</p>}
                        {r.notes && <p><b>Notes:</b> {r.notes}</p>}
                        <p className="muted">
                          From {r.from_name} &lt;{r.from_addr}&gt; · in {r.mailbox} / {r.folder}
                          {r.source && r.source !== 'body' ? ` · attachment: ${r.source}` : ''} · Message-ID {r.message_id}
                        </p>
                      </td>
                    </tr>
                  )]
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
