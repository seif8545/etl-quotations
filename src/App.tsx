import { useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from './lib/supabase'
import type { QuotationDraft } from './lib/types'
import Login from './pages/Login'
import Home from './pages/Home'
import QuotationWizard from './pages/QuotationWizard'
import Admin from './pages/Admin'
import Letter from './pages/Letter'
import Voucher from './pages/Voucher'
import Invoice from './pages/Invoice'
import type { InvoiceData } from './pages/Invoice'
import TextBuilder from './pages/TextBuilder'
import Documents from './pages/Documents'
import PackageBuilder from './pages/PackageBuilder'
import Rates from './pages/Rates'

export type Page = 'home' | 'quotation' | 'letter' | 'voucher' | 'invoice' | 'textdoc' | 'packagetext' | 'documents' | 'rates' | 'admin'

export default function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState<Page>('home')
  const [isAdmin, setIsAdmin] = useState(false)
  /** Admins, plus anyone with q_profiles.can_view_rates. The database enforces the same rule. */
  const [canViewRates, setCanViewRates] = useState(false)
  const [editDraft, setEditDraft] = useState<QuotationDraft | undefined>()
  /**
   * An invoice handed over from the Documents list. `saved` present = the Invoice page is
   * bound to that row and its buttons overwrite it; absent = the figures are only a
   * starting point and saving mints a new row. Cleared on any navigation away, so the
   * page can never open bound to a row the user has since left behind.
   */
  const [editInvoice, setEditInvoice] = useState<{ data: InvoiceData; saved?: { id: number; serial: string } } | undefined>()

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      setLoading(false)
    })
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s))
    return () => sub.subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (!session) { setIsAdmin(false); setCanViewRates(false); return }
    supabase.from('q_profiles').select('role, can_view_rates').eq('id', session.user.id).single()
      .then(({ data }) => {
        setIsAdmin(data?.role === 'admin')
        setCanViewRates(data?.role === 'admin' || data?.can_view_rates === true)
      })
  }, [session])

  if (loading) return <div className="center-page">Loading…</div>
  if (!session) return <Login />

  const go = (p: Page) => {
    if (p !== 'quotation') setEditDraft(undefined)
    if (p !== 'invoice') setEditInvoice(undefined)
    setPage(p)
  }
  const home = () => go('home')
  /** An invoice opened from the list belongs to the list — send it back there, not home,
   *  and let Documents re-read the table so the edit is visible immediately. */
  const leaveInvoice = () => go(editInvoice ? 'documents' : 'home')

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand" onClick={home}>Egypt Top Light</span>
        <button className={`nav-link ${page === 'documents' ? 'on' : ''}`} onClick={() => go('documents')}>Documents</button>
        {canViewRates && (
          <button className={`nav-link ${page === 'rates' ? 'on' : ''}`} onClick={() => go('rates')}>Rates</button>
        )}
        {isAdmin && (
          <button className={`nav-link ${page === 'admin' ? 'on' : ''}`} onClick={() => go('admin')}>Admin</button>
        )}
        <span className="spacer" />
        <span className="user">{session.user.email}</span>
        <button className="link" onClick={() => supabase.auth.signOut()}>Sign out</button>
      </header>
      {page === 'home' && <Home go={go} />}
      {page === 'quotation' && <QuotationWizard done={home} initial={editDraft} />}
      {page === 'letter' && <Letter done={home} />}
      {page === 'voucher' && <Voucher done={home} />}
      {/* A blank Text → Pages document. Saved ones reopen from the Documents list,
          which mounts the same builder over itself. */}
      {page === 'textdoc' && <TextBuilder onClose={home} />}
      {/* A package that starts from nothing but pasted text. The builder is otherwise only
          reachable from a quotation or from a saved package, so without this there was no way
          in for a programme that arrived as an email. It opens on the paste panel. */}
      {page === 'packagetext' && <PackageBuilder importFirst onClose={home} />}
      {page === 'invoice' && (
        /* The editor seeds its state from these props once, on mount. That is safe only
           because leaving the page unmounts it — every open is therefore a fresh mount. */
        <Invoice
          done={leaveInvoice}
          initial={editInvoice?.data}
          savedId={editInvoice?.saved?.id}
          savedSerial={editInvoice?.saved?.serial}
        />
      )}
      {page === 'documents' && (
        <Documents
          openQuotation={(d) => { setEditDraft(d); setPage('quotation') }}
          openInvoice={(data, saved) => { setEditInvoice({ data, saved }); setPage('invoice') }}
          isAdmin={isAdmin}
          uid={session.user.id}
        />
      )}
      {page === 'rates' && (canViewRates ? <Rates /> : <div className="center-page">You don’t have access to rates.</div>)}
      {page === 'admin' && (isAdmin ? <Admin /> : <div className="center-page">Admins only.</div>)}
    </div>
  )
}
