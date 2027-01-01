import { Fragment, useMemo, useState } from 'react';
import DuplicateQuoteDialog from './DuplicateQuoteDialog';
import { quantityWithUnit } from '../../components/billing/UnitSelect';
import { useLoad } from '../../lib/useLoad';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import ApprovalStatusPanel from '../../components/ApprovalStatusPanel';
import QuoteDiscountNotice from './QuoteDiscountNotice';
import QuoteResponsePanel from './QuoteResponsePanel';
import QuoteHandoffPanel from './QuoteHandoffPanel';
import { canAny } from '../../utils/moduleAccess';
import { crmApi, type CrmContact, type CrmLead, type CrmQuote } from '../../lib/api';
import { money } from '../../components/moduleFormat';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { QuoteSimulator } from '../../components/crm/QuoteSimulator';
import { ReservedTeam } from '../../components/crm/ReservedTeam';
import RecordLinksPanel from '../../components/RecordLinksPanel';
import PinButton from '../../components/bookmarks/PinButton';

function refId(
  ref: CrmQuote['dealId'] | CrmQuote['leadId'] | CrmQuote['accountId'] | CrmQuote['customerOrgId'] | CrmQuote['contactId']
): string | undefined {
  if (!ref) return undefined;
  if (typeof ref === 'string') return ref;
  return ref._id;
}

function refLabel(
  ref: CrmQuote['dealId'] | CrmQuote['leadId'] | CrmQuote['accountId'] | CrmQuote['customerOrgId'],
  kind: 'deal' | 'lead' | 'account' | 'customer'
): string {
  if (!ref) return '—';
  if (typeof ref === 'string') return ref;
  if (kind === 'account' || kind === 'customer') return ('name' in ref && ref.name) || '—';
  if (kind === 'lead') {
    const title = ('title' in ref && ref.title) || '—';
    const company = 'companyName' in ref && ref.companyName ? ` — ${ref.companyName}` : '';
    return `${title}${company}`;
  }
  return ('title' in ref && ref.title) || '—';
}

function statusClass(status: string): string {
  switch (status) {
    case 'accepted':
      return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30';
    case 'sent':
      return 'bg-sky-500/15 text-sky-400 border-sky-500/30';
    case 'rejected':
    case 'expired':
      return 'bg-red-500/15 text-red-400 border-red-500/30';
    default:
      return 'bg-[color:var(--bg-page)] text-[color:var(--text-muted)] border-[color:var(--border-subtle)]';
  }
}

function billingLabel(type?: string): string {
  if (type === 'hourly') return 'Hourly';
  if (type === 'milestone') return 'Milestone';
  return 'Fixed';
}

type RecipientOption = { email: string; label: string; source: string };

function addLeadEmails(lead: CrmLead, add: (email?: string, label?: string, source?: string) => void) {
  add(lead.contactEmail, lead.contactName || lead.companyName || lead.title || 'Primary contact', 'Lead');
  for (const c of lead.additionalContacts ?? []) {
    add(c.email, c.name || c.jobTitle || lead.title || 'Additional contact', 'Lead');
  }
}

function collectRecipientEmails(
  quote: CrmQuote,
  lead?: CrmLead | null,
  contacts?: CrmContact[],
  moreLeads?: CrmLead[]
): RecipientOption[] {
  const seen = new Set<string>();
  const options: RecipientOption[] = [];
  const add = (email?: string, label?: string, source?: string) => {
    const e = email?.trim().toLowerCase();
    if (!e || !e.includes('@') || seen.has(e)) return;
    seen.add(e);
    options.push({
      email: e,
      label: label?.trim() || e,
      source: source || 'Contact',
    });
  };

  const leadObj =
    lead ||
    (quote.leadId && typeof quote.leadId === 'object' ? (quote.leadId as CrmLead) : null);
  if (leadObj) addLeadEmails(leadObj, add);

  const contact = quote.contactId && typeof quote.contactId === 'object' ? quote.contactId : null;
  if (contact) add(contact.email, contact.name || 'CRM contact', 'Contact');

  const org = quote.customerOrgId && typeof quote.customerOrgId === 'object' ? quote.customerOrgId : null;
  if (org?.contactEmail) add(org.contactEmail, org.name || 'Customer org', 'Customer');

  for (const c of contacts ?? []) {
    add(c.email, c.name || 'Account contact', 'Contact');
  }

  for (const l of moreLeads ?? []) {
    if (leadObj && l._id === leadObj._id) continue;
    addLeadEmails(l, add);
  }

  return options;
}

export default function CrmQuoteDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  // AUT-379: what the server said when it put a new quotation on the lead's deal.
  const createdNotice = (useLocation().state as { notice?: string } | null)?.notice;
  const { token, user } = useAuth();
  const canUpdate = canAny(user, 'taskflow.crm.quote.update');
  const canCreate = canAny(user, 'taskflow.crm.quote.create');
  const [duplicating, setDuplicating] = useState(false);
  const canDelete = canAny(user, 'taskflow.crm.quote.delete');
  const canSimulate = canAny(user, 'taskflow.crm.quote.create', 'taskflow.crm.quote.update', 'taskflow.crm.quote.approve_margin');
  const canReserve = canAny(user, 'taskflow.crm.quote.reserve_team', 'taskflow.resources.allocation.manage');
  const [teamVersion, setTeamVersion] = useState(0);

  const [quote, setQuote] = useState<CrmQuote | null>(null);
  const [error, setError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionMsg, setActionMsg] = useState('');
  const [sendOpen, setSendOpen] = useState(false);
  const [sendEmail, setSendEmail] = useState('');
  const [sendMessage, setSendMessage] = useState('');
  const [attachPdf, setAttachPdf] = useState(true);
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState('');
  const [useCustomEmail, setUseCustomEmail] = useState(false);
  const [recipientOptions, setRecipientOptions] = useState<RecipientOption[]>([]);
  const [recipientsLoading, setRecipientsLoading] = useState(false);

  const { loading, reload: load } = useLoad(token && id ? `quote:${id}` : null, async (active) => {
    setError('');
    const res = await crmApi.getQuote(id!, token!);
    if (!active()) return;
    if (res.success && res.data) setQuote(res.data as CrmQuote);
    else setError((res as { message?: string }).message ?? 'Quote not found');
  });

  const hours = useMemo(
    () =>
      (quote?.lineItems ?? [])
        .filter((l) => l.billingType === 'hourly')
        .reduce((s, l) => s + (l.quantity || 0), 0),
    [quote]
  );

  const displayTotal = quote?.total ?? quote?.subtotal ?? 0;

  async function openSendDialog() {
    if (!quote || !token) return;
    // AUT-379: a quotation without a deal has nothing to join after acceptance.
    if (!quote.dealId && !window.confirm('This quotation has no deal, so after acceptance its contract and invoice have no deal or project to join. Continue anyway?')) return;
    setSendError('');
    setSendOpen(true);
    setRecipientsLoading(true);
    setRecipientOptions([]);
    setUseCustomEmail(false);
    setSendEmail('');

    let lead: CrmLead | null = null;
    let contacts: CrmContact[] = [];
    let moreLeads: CrmLead[] = [];
    const leadId = refId(quote.leadId);
    const dealId = refId(quote.dealId);
    let accountId = refId(quote.accountId);
    const customerOrgId = refId(quote.customerOrgId);

    try {
      const [leadRes, dealsRes, leadsRes] = await Promise.all([
        leadId ? crmApi.getLead(leadId, token) : Promise.resolve(null),
        crmApi.listDeals(token).catch(() => null),
        crmApi.listLeads(token, { limit: 100 }).catch(() => null),
      ]);

      if (leadRes?.success && leadRes.data) lead = leadRes.data as CrmLead;

      if (dealsRes?.success && dealsRes.data) {
        const deals = dealsRes.data as Array<{
          _id: string;
          leadId?: string | { _id: string };
          accountId?: string | { _id: string };
          contactId?: string | { _id: string; name?: string; email?: string };
        }>;
        const deal = dealId ? deals.find((d) => d._id === dealId) : undefined;
        if (deal) {
          if (!accountId) accountId = refId(deal.accountId as CrmQuote['accountId']);
          const dealLeadId = refId(deal.leadId as CrmQuote['leadId']);
          if (!lead && dealLeadId) {
            const dl = await crmApi.getLead(dealLeadId, token);
            if (dl.success && dl.data) lead = dl.data as CrmLead;
          }
          if (deal.contactId && typeof deal.contactId === 'object' && deal.contactId.email) {
            contacts.push({
              _id: deal.contactId._id,
              name: deal.contactId.name || 'Deal contact',
              email: deal.contactId.email,
            } as CrmContact);
          }
        }
      }

      if (accountId || customerOrgId) {
        const cRes = await crmApi.listContacts(token, {
          ...(accountId ? { accountId } : {}),
          ...(customerOrgId ? { customerOrgId } : {}),
        });
        if (cRes.success && cRes.data) {
          contacts = [...contacts, ...(cRes.data as CrmContact[])];
        }
      }

      if (leadsRes?.success && leadsRes.data) {
        const raw = leadsRes.data as CrmLead[] | { data: CrmLead[] };
        moreLeads = Array.isArray(raw) ? raw : raw.data ?? [];
        if (!lead && leadId) {
          lead = moreLeads.find((l) => l._id === leadId) ?? lead;
        }
      }
    } catch {
      /* keep whatever we can collect */
    }

    const options = collectRecipientEmails(quote, lead, contacts, moreLeads);

    setRecipientOptions(options);
    setRecipientsLoading(false);
    if (options.length > 0) {
      setSendEmail(options[0].email);
      setUseCustomEmail(false);
    } else {
      setUseCustomEmail(true);
    }
  }

  async function handleDownloadPdf() {
    if (!quote) return;
    if (!token) return;
    const slug = (quote.title || 'quote').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    const r = await crmApi.downloadQuotePdf(quote._id, `quote-${slug || quote._id}.pdf`, token);
    setActionMsg(r.success ? 'PDF downloaded.' : r.message ?? 'Could not make the PDF');
  }

  async function handleStatus(status: 'accepted' | 'rejected') {
    if (!token || !quote || !canUpdate) return;
    if (status === 'accepted' && !quote.dealId && !quote.projectId && !window.confirm('This quotation has no deal, so after acceptance its contract and invoice have no deal or project to join. Continue anyway?')) return;
    setActionBusy(true);
    setActionMsg('');
    const res = await crmApi.updateQuote(quote._id, { status }, token);
    setActionBusy(false);
    if (res.success) {
      const data = res.data as CrmQuote & { converted?: { contractId?: string; invoiceId?: string } };
      setQuote({ ...quote, ...data, status });
      if (status === 'accepted' && data.converted?.contractId) {
        setActionMsg('Quote accepted. Draft contract and invoice were created.');
      } else {
        setActionMsg(`Quote marked as ${status}.`);
      }
    } else {
      setActionMsg((res as { message?: string }).message ?? 'Update failed');
    }
  }

  async function handleDelete() {
    if (!token || !quote || !canDelete) return;
    if (!confirm('Delete this draft quote?')) return;
    setActionBusy(true);
    const res = await crmApi.deleteQuote(quote._id, token);
    setActionBusy(false);
    if (res.success) navigate('/crm/quotes');
    else setActionMsg((res as { message?: string }).message ?? 'Delete failed');
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !quote || !sendEmail.trim()) return;
    setSendBusy(true);
    setSendError('');
    try {
      // The PDF is made on the server from the quote template (AUT-251).
      const body = { toEmail: sendEmail.trim(), message: sendMessage.trim() || undefined, attachPdf };
      const res = await crmApi.sendQuote(quote._id, body, token);
      setSendBusy(false);
      if (res.success) {
        setSendOpen(false);
        setSendEmail('');
        setSendMessage('');
        setActionMsg('Quotation emailed successfully.');
        load();
      } else {
        setSendError((res as { message?: string }).message ?? 'Failed to send');
      }
    } catch {
      setSendBusy(false);
      setSendError('Failed to send email');
    }
  }

  if (loading) {
    return <ModuleLoader label="Loading quotation…" />;
  }

  if (error || !quote) {
    return (
      <div className="p-8 space-y-3">
        <p className="text-sm text-red-400">{error || 'Quote not found'}</p>
        <Link to="/crm/quotes" className="text-sm text-[color:var(--accent)] hover:underline">
          ← Back to quotes
        </Link>
      </div>
    );
  }

  const customerId = refId(quote.customerOrgId);
  const dealId = refId(quote.dealId);
  const leadId = refId(quote.leadId);

  return (
    <div className="p-6 lg:p-8 w-full space-y-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-2">
          <Link to="/crm/quotes" className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--accent)]">
            ← Quotes
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-2"><h1 className="text-xl font-semibold text-[color:var(--text-primary)]">{quote.title}</h1>{id && <PinButton type="quote" id={id} />}</div>
            <span
              className={`text-[11px] font-medium px-2 py-0.5 rounded-full border capitalize ${statusClass(quote.status)}`}
            >
              {quote.status}
            </span>
          </div>
          <p className="text-sm text-[color:var(--text-muted)]">
            {money(displayTotal, quote.currency)}
            {hours > 0 ? ` · ${hours} hrs` : ''}
            {quote.lineItems?.length ? ` · ${quote.lineItems.length} line(s)` : ''}
            {quote.version ? ` · v${quote.version}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleDownloadPdf()}
            className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
          >
            Download PDF
          </button>
          {canCreate && token && (
            <button
              type="button"
              onClick={() => setDuplicating(true)}
              className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
            >
              Duplicate
            </button>
          )}
          {duplicating && token && <DuplicateQuoteDialog quote={quote} token={token} onClose={() => setDuplicating(false)} />}
          {(quote.status === 'draft' || quote.status === 'sent') && canUpdate && (
            <Link
              to={`/crm/quotes/${quote._id}/edit`}
              className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)]"
            >
              Edit
            </Link>
          )}
          {canUpdate && (
            <button
              type="button"
              onClick={openSendDialog}
              disabled={!quote.issueDate}
              title={quote.issueDate ? undefined : 'Set the issue date (Edit) before sending'}
              className="btn-primary px-3 py-2 rounded-lg text-sm disabled:opacity-50"
            >
              Send via email
            </button>
          )}
          {(quote.status === 'draft' || quote.status === 'sent') && canUpdate && (
            <>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleStatus('accepted')}
                className="px-3 py-2 rounded-lg border border-emerald-500/40 text-sm text-emerald-400 hover:bg-emerald-500/10 disabled:opacity-50"
              >
                Accept
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleStatus('rejected')}
                className="px-3 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)] disabled:opacity-50"
              >
                Reject
              </button>
            </>
          )}
          {quote.status === 'draft' && canDelete && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleDelete()}
              className="px-3 py-2 rounded-lg border border-red-500/40 text-sm text-red-400 hover:bg-red-500/10 disabled:opacity-50"
            >
              Delete
            </button>
          )}
        </div>
      </div>

      {createdNotice && <p className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm">{createdNotice}</p>}
      {actionMsg && (
        <div className="p-3 rounded-lg bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)]">
          {actionMsg}
        </div>
      )}

      <QuoteResponsePanel quote={quote} canUpdate={canUpdate} />
      <QuoteHandoffPanel quote={quote} canUpdate={canUpdate} onChanged={load} />
      <QuoteDiscountNotice quote={quote} />
      <ApprovalStatusPanel recordType="quote" recordId={quote._id} refreshKey={`${quote.status}|${actionMsg}|${sendError}`} actionLabel="send or accept it" />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section className="lg:col-span-2 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] overflow-hidden">
          <div className="px-5 py-3 border-b border-[color:var(--border-subtle)]">
            <h2 className="text-sm font-semibold">Line items</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                  <th className="px-5 py-2.5 font-medium">Feature</th>
                  <th className="px-3 py-2.5 font-medium">Type</th>
                  <th className="px-3 py-2.5 font-medium">Qty</th>
                  <th className="px-3 py-2.5 font-medium">Rate</th>
                  <th className="px-3 py-2.5 font-medium">Tax</th>
                  <th className="px-5 py-2.5 font-medium text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {(quote.lineItems ?? []).map((line, i) => {
                  // A heading where a section starts, and its subtotal after its last line (AUT-380).
                  const all = quote.lineItems ?? [];
                  const section = ((line as { section?: string }).section ?? '').trim();
                  const prev = i > 0 ? ((all[i - 1] as { section?: string }).section ?? '').trim() : null;
                  const next = i < all.length - 1 ? ((all[i + 1] as { section?: string }).section ?? '').trim() : null;
                  const info = (quote as { sections?: Array<{ name: string; subtotal: number; optional: boolean }> }).sections?.find((x) => x.name === section);
                  return (
                  <Fragment key={i}>
                  {section && section !== prev && (
                    <tr className="bg-[color:var(--bg-page)]">
                      <td colSpan={6} className="px-5 py-2 text-[12px] font-semibold">
                        {section}
                        {info?.optional && <span className="ml-2 font-normal text-[color:var(--text-muted)]">Optional, not in the total</span>}
                      </td>
                    </tr>
                  )}
                  <tr className="border-b border-[color:var(--border-subtle)]/60 last:border-0">
                    <td className="px-5 py-3">
                      <p className="text-[color:var(--text-primary)]">{line.description}</p>
                      {line.category && (
                        <p className="text-[11px] text-[color:var(--text-muted)]">{line.category}</p>
                      )}
                    </td>
                    <td className="px-3 py-3 text-[color:var(--text-muted)]">{billingLabel(line.billingType)}</td>
                    <td className="px-3 py-3 text-[color:var(--text-muted)]">
                      {quantityWithUnit(line.quantity, line.billingType === 'milestone' ? undefined : line.unit) ?? (line.billingType === 'hourly' ? `${line.quantity} hrs` : line.quantity)}
                    </td>
                    <td className="px-3 py-3 text-[color:var(--text-muted)]">
                      {line.billingType === 'hourly'
                        ? `${money(line.unitPrice, quote.currency)}/hr`
                        : money(line.unitPrice, quote.currency)}
                    </td>
                    <td className="px-3 py-3 text-[color:var(--text-muted)]">{line.taxRate ?? 0}%</td>
                    <td className="px-5 py-3 text-right text-[color:var(--text-primary)]">
                      {money(line.amount ?? 0, quote.currency)}
                    </td>
                  </tr>
                  {section && section !== next && info && (
                    <tr className="border-b border-[color:var(--border-subtle)]">
                      <td colSpan={5} className="px-5 py-2 text-right text-[12px] text-[color:var(--text-muted)]">Subtotal, {section}</td>
                      <td className="px-5 py-2 text-right text-[13px] font-semibold">{money(info.subtotal, quote.currency)}</td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
                {(quote.lineItems ?? []).length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-5 py-8 text-center text-[color:var(--text-muted)]">
                      No line items
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <div className="space-y-4">
          {canSimulate && token && (quote.status === 'draft' || quote.status === 'sent') && (
            <QuoteSimulator
              token={token}
              input={{
                quoteId: quote._id,
                currency: quote.currency,
                discountPercent: quote.discountPercent,
                issueDate: quote.issueDate,
                lineItems: quote.lineItems ?? [],
              }}
              canReserve={canReserve}
              onReserved={() => setTeamVersion((v) => v + 1)}
            />
          )}
          {token && <ReservedTeam key={`${quote.status}|${teamVersion}`} token={token} quoteId={quote._id} canRelease={canReserve} />}
          <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-5 space-y-3">
            <h2 className="text-sm font-semibold">Details</h2>
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Customer</dt>
                <dd className="text-right">
                  {customerId ? (
                    <Link to={`/admin/customer-orgs/${customerId}`} className="text-[color:var(--accent)] hover:underline">
                      {refLabel(quote.customerOrgId, 'customer')}
                    </Link>
                  ) : (
                    refLabel(quote.customerOrgId ?? quote.accountId, 'account')
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Deal</dt>
                <dd className="text-right text-[color:var(--text-primary)]">
                  {dealId ? (
                    <Link to="/crm/deals" className="text-[color:var(--accent)] hover:underline">
                      {refLabel(quote.dealId, 'deal')}
                    </Link>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Lead</dt>
                <dd className="text-right text-[color:var(--text-primary)]">
                  {leadId ? (
                    <Link to={`/crm/leads/${leadId}`} className="text-[color:var(--accent)] hover:underline">
                      {refLabel(quote.leadId, 'lead')}
                    </Link>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
              {quote.projectId && (
                <div className="flex justify-between gap-3">
                  <dt className="text-[color:var(--text-muted)]">Project</dt>
                  <dd>
                    <Link to={`/projects/${quote.projectId}/dashboard`} className="text-[color:var(--accent)] hover:underline">
                      Open project
                    </Link>
                  </dd>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Currency</dt>
                <dd>{quote.currency}</dd>
              </div>
              {quote.taxCode && (
                <div className="flex justify-between gap-3">
                  <dt className="text-[color:var(--text-muted)]">Tax code</dt>
                  <dd>{quote.taxCode}</dd>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Issue date</dt>
                <dd>
                  {quote.issueDate ? (
                    formatDateDDMMYYYY(String(quote.issueDate).slice(0, 10))
                  ) : (
                    <span className="text-amber-400">Not set — edit to choose it</span>
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Valid until</dt>
                <dd>{quote.validUntil ? formatDateDDMMYYYY(String(quote.validUntil).slice(0, 10)) : '—'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-[color:var(--text-muted)]">Created</dt>
                <dd>{quote.createdAt ? formatDateDDMMYYYY(quote.createdAt) : '—'}</dd>
              </div>
            </dl>
          </section>

          <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-5 space-y-3">
            <h2 className="text-sm font-semibold">History</h2>
            {(() => {
              const entries =
                (quote.history?.length ?? 0) > 0
                  ? [...(quote.history ?? [])]
                  : quote.createdAt
                    ? [
                        {
                          at: quote.createdAt,
                          action: 'created' as const,
                          message: 'Quotation created',
                          userId: quote.createdBy,
                        },
                      ]
                    : [];
              if (entries.length === 0) {
                return (
                  <p className="text-[13px] text-[color:var(--text-muted)]">
                    No history yet. Edits, emails, and status changes will appear here.
                  </p>
                );
              }
              return (
                <ul className="space-y-3 max-h-80 overflow-y-auto">
                  {entries
                    .slice()
                    .reverse()
                    .map((entry, idx) => {
                      const who =
                        entry.userId && typeof entry.userId === 'object'
                          ? entry.userId.name || entry.userId.email
                          : undefined;
                      return (
                        <li
                          key={`${entry.at}-${idx}`}
                          className="text-sm border-l-2 border-[color:var(--border-subtle)] pl-3"
                        >
                          <p className="text-[color:var(--text-primary)]">{entry.message}</p>
                          <p className="text-[11px] text-[color:var(--text-muted)] mt-0.5">
                            {entry.at ? formatDateDDMMYYYY(entry.at) : '—'}
                            {entry.at
                              ? ` · ${new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                              : ''}
                            {who ? ` · ${who}` : ''}
                            {entry.action ? ` · ${entry.action.replace('_', ' ')}` : ''}
                          </p>
                        </li>
                      );
                    })}
                </ul>
              );
            })()}
          </section>

          <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-5 space-y-2">
            <h2 className="text-sm font-semibold">Totals</h2>
            <div className="flex justify-between text-sm">
              <span className="text-[color:var(--text-muted)]">Subtotal</span>
              <span>{money(quote.subtotal ?? 0, quote.currency)}</span>
            </div>
            {(quote.discountAmount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-[color:var(--text-muted)]">
                  Discount{quote.discountPercent ? ` (${quote.discountPercent}%)` : ''}
                </span>
                <span>−{money(quote.discountAmount ?? 0, quote.currency)}</span>
              </div>
            )}
            {(quote.taxTotal ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-[color:var(--text-muted)]">Tax</span>
                <span>{money(quote.taxTotal ?? 0, quote.currency)}</span>
              </div>
            )}
            <div className="flex justify-between text-sm font-semibold pt-2 border-t border-[color:var(--border-subtle)]">
              <span>Total</span>
              <span>{money(displayTotal, quote.currency)}</span>
            </div>
          </section>

          {quote.notes?.trim() && (
            <section className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-5 space-y-2">
              <h2 className="text-sm font-semibold">Notes</h2>
              <p className="text-sm text-[color:var(--text-muted)] whitespace-pre-wrap">{quote.notes}</p>
            </section>
          )}
          {id && <RecordLinksPanel type="quote" id={id} />}
        </div>
      </div>

      {sendOpen && (
        <div
          className="fixed inset-0 z-50 grid place-items-center p-4 bg-black/60 backdrop-blur-sm"
          onClick={() => !sendBusy && setSendOpen(false)}
        >
          <form
            onSubmit={handleSend}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-6 space-y-4 shadow-xl"
          >
            <h2 className="text-lg font-semibold">Send quotation</h2>
            <p className="text-sm text-[color:var(--text-muted)]">
              Emails the quotation summary{attachPdf ? ' with a PDF attachment' : ''}.
            </p>
            {sendError && (
              <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-sm">
                {sendError}
              </div>
            )}

            <div className="space-y-2">
              <span className="text-sm font-medium">Recipient</span>
              {recipientsLoading ? (
                <p className="text-[13px] text-[color:var(--text-muted)]">Loading contacts from lead…</p>
              ) : (
                <>
                  <select
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    value={useCustomEmail ? '__custom__' : sendEmail}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === '__custom__') {
                        setUseCustomEmail(true);
                        setSendEmail('');
                      } else {
                        setUseCustomEmail(false);
                        setSendEmail(v);
                      }
                    }}
                  >
                    {recipientOptions.length === 0 && (
                      <option value="__custom__">No lead emails found — type below</option>
                    )}
                    {recipientOptions.map((opt) => (
                      <option key={opt.email} value={opt.email}>
                        {opt.label} — {opt.email} ({opt.source})
                      </option>
                    ))}
                    <option value="__custom__">Other email…</option>
                  </select>

                  {recipientOptions.length > 0 && !useCustomEmail && (
                    <div className="space-y-1 max-h-40 overflow-y-auto rounded-lg border border-[color:var(--border-subtle)] p-1.5 bg-[color:var(--bg-page)]">
                      {recipientOptions.map((opt) => {
                        const selected = sendEmail === opt.email;
                        return (
                          <button
                            key={opt.email}
                            type="button"
                            onClick={() => {
                              setUseCustomEmail(false);
                              setSendEmail(opt.email);
                            }}
                            className={`w-full text-left rounded-lg px-2.5 py-2 text-sm ${
                              selected
                                ? 'bg-[color:var(--accent)]/15 ring-1 ring-[color:var(--accent)]/40'
                                : 'hover:bg-[color:var(--bg-elevated)]'
                            }`}
                          >
                            <span className="block font-medium truncate">{opt.label}</span>
                            <span className="block text-[12px] text-[color:var(--text-muted)] truncate">
                              {opt.email}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {useCustomEmail && (
                    <input
                      type="email"
                      required
                      value={sendEmail}
                      onChange={(e) => setSendEmail(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                      placeholder="client@company.com"
                      autoFocus
                    />
                  )}

                  {!recipientsLoading && recipientOptions.length === 0 && (
                    <p className="text-[12px] text-amber-400">
                      No emails on the linked lead/account. Add a contact email on the lead, or type
                      one above.
                    </p>
                  )}
                </>
              )}
            </div>
            <label className="block text-sm space-y-1.5">
              <span className="font-medium">Message (optional)</span>
              <textarea
                value={sendMessage}
                onChange={(e) => setSendMessage(e.target.value)}
                rows={3}
                className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                placeholder="Short note to include in the email…"
              />
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={attachPdf}
                onChange={(e) => setAttachPdf(e.target.checked)}
                className="rounded border-[color:var(--border-subtle)]"
              />
              Attach PDF quotation
            </label>
            <div className="flex gap-2 pt-1">
              <button type="submit" disabled={sendBusy} className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50">
                {sendBusy ? 'Sending…' : 'Send'}
              </button>
              <button
                type="button"
                disabled={sendBusy}
                onClick={() => setSendOpen(false)}
                className="px-4 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-muted)]"
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
