import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { procurementApi, type PurchaseRequest, type VendorListRow } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { money, nameOf } from '../../components/moduleFormat';
import { fmtDate } from '../../components/crudFormat';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';

const TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = { submitted: 'amber', quoting: 'blue', converted: 'green', rejected: 'red', cancelled: 'slate' };

/** Requests raised from Me: collect quotes, choose one with a reason, raise the PO (AUT-201). */
export function ProcurementRequests() {
  const { token } = useAuth();
  const [rows, setRows] = useState<PurchaseRequest[]>([]);
  const [status, setStatus] = useState('open');
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!token) return;
    procurementApi.listRequests(token, status === 'open' || status === 'all' ? undefined : status).then((r) => {
      setLoading(false);
      if (r.success && r.data) setRows(status === 'open' ? r.data.filter((x) => x.status === 'submitted' || x.status === 'quoting') : r.data);
    });
  }, [token, status]);
  useEffect(load, [load]);
  return (
    <SectionPage
      title="Purchase requests"
      subtitle="What people asked to have bought. Get quotes, choose one, then raise the purchase order."
      toolbar={
        <Select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">Open</option>
          <option value="all">All</option>
          {['submitted', 'quoting', 'converted', 'rejected', 'cancelled'].map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
      }
    >
      {loading ? <ModuleLoader size="block" label="Loading requests…" /> : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No requests here.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Request</th>
                <th className="text-left px-4 py-2.5 font-medium">From</th>
                <th className="text-right px-4 py-2.5 font-medium">Rough cost</th>
                <th className="text-left px-4 py-2.5 font-medium">Quotes</th>
                <th className="text-left px-4 py-2.5 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id} onClick={() => setOpenId(r._id)} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)] cursor-pointer">
                  <td className="px-4 py-2.5"><p className="font-medium">{r.item}</p><p className="text-[11px] text-[color:var(--text-muted)]">{r.number} · {fmtDate(r.createdAt)}{r.neededBy ? ` · needed by ${fmtDate(r.neededBy)}` : ''}</p></td>
                  <td className="px-4 py-2.5">{nameOf(r.requestedBy, '—')}{r.department ? <p className="text-[11px] text-[color:var(--text-muted)]">{r.department}</p> : null}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{r.estimatedCost ? money(r.estimatedCost, r.currency) : '—'}</td>
                  <td className="px-4 py-2.5">{r.quotes.length || '—'}</td>
                  <td className="px-4 py-2.5"><StatusPill label={r.status} tone={TONE[r.status]} />{r.purchaseOrderId && <p className="text-[11px] text-[color:var(--text-muted)]">{r.purchaseOrderId.poNumber}</p>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {openId && <RequestModal id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </SectionPage>
  );
}

function RequestModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { token } = useAuth();
  const [pr, setPr] = useState<PurchaseRequest | null>(null);
  const [vendors, setVendors] = useState<VendorListRow[]>([]);
  const [quote, setQuote] = useState({ vendorAccountId: '', amount: '', currency: '', validUntil: '', leadTimeDays: '', reference: '', notes: '' });
  const [quoteFile, setQuoteFile] = useState<File | null>(null);
  const [choice, setChoice] = useState<{ quoteId: string; reason: string } | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [convertVendor, setConvertVendor] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token) return;
    procurementApi.getRequest(id, token).then((r) => r.success && r.data && setPr(r.data));
    procurementApi.listVendors(token).then((r) => r.success && r.data && setVendors(r.data));
  }, [id, token]);
  const run = async (fn: () => Promise<{ success: boolean; message?: string; data?: PurchaseRequest }>) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.success) return alert(r.message);
    if (r.data) setPr(r.data);
    onChanged();
  };
  if (!pr) return <Modal title="Purchase request" onClose={onClose}><ModuleLoader size="block" label="Loading…" /></Modal>;
  const open = pr.status === 'submitted' || pr.status === 'quoting';
  const usable = vendors.filter((v) => !v.vendor || (v.vendor.active && v.vendor.approvalStatus === 'approved'));
  return (
    <Modal title={`${pr.number} · ${pr.item}`} onClose={onClose} wide footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      <div className="space-y-4 text-sm">
        <div className="grid grid-cols-2 gap-3">
          <p><span className="text-[color:var(--text-muted)]">From:</span> {nameOf(pr.requestedBy, '—')}{pr.department ? ` (${pr.department})` : ''}</p>
          <p><span className="text-[color:var(--text-muted)]">Project:</span> {typeof pr.projectId === 'object' && pr.projectId?.name ? pr.projectId.name : '—'}</p>
          <p><span className="text-[color:var(--text-muted)]">Quantity:</span> {pr.quantity}</p>
          <p><span className="text-[color:var(--text-muted)]">Rough cost:</span> {pr.estimatedCost ? money(pr.estimatedCost, pr.currency) : '—'}</p>
        </div>
        <p className="whitespace-pre-wrap">{pr.reason}</p>
        {pr.status === 'rejected' && <p className="text-rose-500">Turned down: {pr.rejectReason}</p>}
        {pr.purchaseOrderId && <p>Purchase order {pr.purchaseOrderId.poNumber} ({pr.purchaseOrderId.status}).</p>}

        <div>
          <h3 className="font-semibold mb-2">Quotes</h3>
          {pr.quotes.length === 0 ? <p className="text-[color:var(--text-muted)]">No quotes yet. They're optional: you can raise the PO straight away.</p> : (
            <table className="w-full">
              <tbody>
                {pr.quotes.map((q) => {
                  const chosen = pr.chosenQuoteId === q._id;
                  return (
                    <tr key={q._id} className="border-t border-[color:var(--border-subtle)]">
                      <td className="py-2 pr-3"><p className="font-medium">{nameOf(q.vendorAccountId, '—')}{chosen ? ' · chosen' : ''}</p><p className="text-[11px] text-[color:var(--text-muted)]">{[q.reference, q.leadTimeDays != null ? `${q.leadTimeDays} days` : '', q.validUntil ? `valid to ${fmtDate(q.validUntil)}` : ''].filter(Boolean).join(' · ')}</p>{q.file && token && <button type="button" onClick={() => procurementApi.openQuoteFile(pr._id, q._id, token)} className="text-[11px] text-[color:var(--accent)] hover:underline">{q.file.originalName}</button>}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">{money(q.amount, q.currency)}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        {open && !chosen && <button onClick={() => setChoice({ quoteId: q._id, reason: '' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Choose</button>}
                        {open && <button onClick={() => token && run(() => procurementApi.removeQuote(pr._id, q._id, token))} className="text-rose-500 hover:underline text-xs">Remove</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {pr.choiceReason && <p className="text-[12px] text-[color:var(--text-muted)] mt-1">Why: {pr.choiceReason}</p>}
        </div>

        {open && (
          <div className="rounded-xl border border-[color:var(--border-subtle)] p-3 space-y-2">
            <h3 className="font-semibold">Add a quote</h3>
            <div className="grid grid-cols-3 gap-2">
              <Field label="Vendor"><Select value={quote.vendorAccountId} onChange={(e) => setQuote({ ...quote, vendorAccountId: e.target.value })}><option value="">Choose…</option>{usable.map((v) => <option key={v._id} value={v._id}>{v.name}</option>)}</Select></Field>
              <Field label="Amount (total)"><TextInput type="number" min={0} value={quote.amount} onChange={(e) => setQuote({ ...quote, amount: e.target.value })} /></Field>
              <Field label="Currency"><TextInput value={quote.currency} placeholder={pr.currency} maxLength={3} onChange={(e) => setQuote({ ...quote, currency: e.target.value.toUpperCase() })} /></Field>
              <Field label="Valid until"><TextInput type="date" value={quote.validUntil} onChange={(e) => setQuote({ ...quote, validUntil: e.target.value })} /></Field>
              <Field label="Lead time (days)"><TextInput type="number" min={0} value={quote.leadTimeDays} onChange={(e) => setQuote({ ...quote, leadTimeDays: e.target.value })} /></Field>
              <Field label="Quote reference"><TextInput value={quote.reference} onChange={(e) => setQuote({ ...quote, reference: e.target.value })} /></Field>
              <Field label="Vendor's quote file (optional)"><input type="file" aria-label="Vendor's quote file" onChange={(e) => setQuoteFile(e.target.files?.[0] ?? null)} className="text-sm" /></Field>
            </div>
            <PrimaryButton disabled={busy || !quote.vendorAccountId || !quote.amount} onClick={() => token && run(async () => {
              const r = await procurementApi.addQuote(pr._id, { ...quote, amount: Number(quote.amount) }, token, quoteFile);
              if (r.success) {
                setQuote({ vendorAccountId: '', amount: '', currency: '', validUntil: '', leadTimeDays: '', reference: '', notes: '' });
                setQuoteFile(null);
              }
              return r;
            })}>Add quote</PrimaryButton>
          </div>
        )}

        {open && (
          <div className="flex flex-wrap items-end gap-2">
            {pr.quotes.length === 0 && (
              <div className="w-64"><Field label="Vendor for the PO"><Select value={convertVendor} onChange={(e) => setConvertVendor(e.target.value)}><option value="">Choose…</option>{usable.map((v) => <option key={v._id} value={v._id}>{v.name}</option>)}</Select></Field></div>
            )}
            <PrimaryButton disabled={busy || (pr.quotes.length > 0 ? !pr.chosenQuoteId : !convertVendor)} onClick={() => token && run(() => procurementApi.convertRequest(pr._id, pr.quotes.length ? {} : { vendorAccountId: convertVendor }, token))}>Raise draft PO</PrimaryButton>
            <GhostButton onClick={() => setRejecting('')}>Turn down</GhostButton>
          </div>
        )}
      </div>

      {choice && (
        <Modal title="Choose this quote" onClose={() => setChoice(null)} footer={<><GhostButton onClick={() => setChoice(null)}>Cancel</GhostButton><PrimaryButton disabled={!choice.reason.trim()} onClick={() => token && run(async () => { const r = await procurementApi.chooseQuote(pr._id, choice.quoteId, choice.reason, token); if (r.success) setChoice(null); return r; })}>Choose</PrimaryButton></>}>
          <Field label="Why this one"><TextArea rows={3} value={choice.reason} placeholder="Cheapest, fastest delivery, better warranty…" onChange={(e) => setChoice({ ...choice, reason: e.target.value })} /></Field>
        </Modal>
      )}
      {rejecting !== null && (
        <Modal title="Turn down the request" onClose={() => setRejecting(null)} footer={<><GhostButton onClick={() => setRejecting(null)}>Cancel</GhostButton><PrimaryButton disabled={!rejecting.trim()} onClick={() => token && run(async () => { const r = await procurementApi.rejectRequest(pr._id, rejecting, token); if (r.success) setRejecting(null); return r; })}>Turn down</PrimaryButton></>}>
          <Field label="Reason (the requester sees it)"><TextArea rows={3} value={rejecting} onChange={(e) => setRejecting(e.target.value)} /></Field>
        </Modal>
      )}
    </Modal>
  );
}
