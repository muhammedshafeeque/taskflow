import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { procurementApi, projectsApi, type PurchaseRequest } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, StatusPill, TextArea, TextInput, Select } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import { fmtDate } from '../../components/crudFormat';

const TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = { submitted: 'amber', quoting: 'blue', converted: 'green', rejected: 'red', cancelled: 'slate' };
const LABEL: Record<string, string> = { submitted: 'With procurement', quoting: 'Getting quotes', converted: 'PO raised', rejected: 'Turned down', cancelled: 'Withdrawn' };
const PO_LABEL: Record<string, string> = { draft: 'PO being prepared', pending_approval: 'PO waiting for approval', approved: 'PO approved', ordered: 'Ordered', partially_received: 'Partly delivered', received: 'Delivered', cancelled: 'PO cancelled' };

/** Ask procurement to buy something, and follow it to delivery (AUT-201). */
export function PurchaseRequestsTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<PurchaseRequest[]>([]);
  const [error, setError] = useState('');
  const [form, setForm] = useState<Record<string, string> | null>(null);
  const [projects, setProjects] = useState<Array<{ _id: string; name: string }>>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    procurementApi.myRequests(token).then((r) => (r.success ? (setRows(r.data ?? []), setError('')) : setError(r.message ?? 'Could not load your requests')));
  }, [token]);
  useEffect(load, [load]);
  useEffect(() => {
    if (token && form && !projects.length) projectsApi.listAllSummary(token).then((r) => { if (r.success && r.data) setProjects(((r.data as unknown as { data?: Array<{ _id: string; name: string }> }).data) ?? []); });
  }, [token, form, projects.length]);

  const submit = async () => {
    if (!token || !form) return;
    setBusy(true);
    const r = await procurementApi.createMyRequest({ ...form, quantity: Number(form.quantity || 1), estimatedCost: Number(form.estimatedCost || 0) }, token);
    setBusy(false);
    if (r.success) { setForm(null); load(); } else alert(r.message);
  };
  const withdraw = async (id: string) => {
    if (!token || !confirm('Withdraw this request?')) return;
    const r = await procurementApi.cancelMyRequest(id, token);
    if (!r.success) alert(r.message);
    load();
  };

  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Purchase requests</h2>
        <PrimaryButton onClick={() => setForm({ item: '', reason: '', quantity: '1', estimatedCost: '', currency: '', projectId: '', neededBy: '' })}>+ New request</PrimaryButton>
      </div>
      {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
      {rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">Need a laptop, a licence or anything else bought? Ask procurement here and follow it until it arrives.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                <th className="py-2 pr-3">Request</th><th className="py-2 pr-3">Rough cost</th><th className="py-2 pr-3">Where it is</th><th className="py-2 pr-3">Raised</th><th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r._id} className="border-b border-[color:var(--border-subtle)] last:border-0">
                  <td className="py-2 pr-3"><p className="font-medium">{r.item}</p><p className="text-[11px] text-[color:var(--text-muted)]">{r.number}{typeof r.projectId === 'object' && r.projectId?.name ? ` · ${r.projectId.name}` : ''}</p></td>
                  <td className="py-2 pr-3 tabular-nums">{r.estimatedCost ? money(r.estimatedCost, r.currency) : '—'}</td>
                  <td className="py-2 pr-3">
                    <StatusPill label={LABEL[r.status] ?? r.status} tone={TONE[r.status]} />
                    {r.purchaseOrderId && <p className="text-[11px] text-[color:var(--text-muted)] mt-1">{r.purchaseOrderId.poNumber}: {PO_LABEL[r.purchaseOrderId.status] ?? r.purchaseOrderId.status}</p>}
                    {r.status === 'rejected' && r.rejectReason && <p className="text-[11px] text-[color:var(--text-muted)] mt-1">{r.rejectReason}</p>}
                  </td>
                  <td className="py-2 pr-3 text-[color:var(--text-muted)]">{fmtDate(r.createdAt)}</td>
                  <td className="py-2 text-right">{(r.status === 'submitted' || r.status === 'quoting') && <button onClick={() => withdraw(r._id)} className="text-rose-500 hover:underline text-xs">Withdraw</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {form && (
        <Modal title="New purchase request" onClose={() => setForm(null)} footer={<><GhostButton onClick={() => setForm(null)}>Cancel</GhostButton><PrimaryButton disabled={busy} onClick={submit}>Send to procurement</PrimaryButton></>}>
          <Field label="What do you need?"><TextInput value={form.item} placeholder="A 14-inch laptop, a Figma seat…" onChange={(e) => setForm({ ...form, item: e.target.value })} /></Field>
          <Field label="Why"><TextArea rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Quantity"><TextInput type="number" min={1} value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} /></Field>
            <Field label="Rough cost (total)"><TextInput type="number" min={0} value={form.estimatedCost} onChange={(e) => setForm({ ...form, estimatedCost: e.target.value })} /></Field>
            <Field label="Currency"><TextInput value={form.currency} placeholder="Default" maxLength={3} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} /></Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Project (optional)">
              <Select value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
                <option value="">None</option>
                {projects.map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}
              </Select>
            </Field>
            <Field label="Needed by (optional)"><TextInput type="date" value={form.neededBy} onChange={(e) => setForm({ ...form, neededBy: e.target.value })} /></Field>
          </div>
        </Modal>
      )}
    </div>
  );
}
