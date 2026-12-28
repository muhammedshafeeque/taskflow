import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import {
  assetsApi,
  coreApi,
  documentsApi,
  lifecycleApi,
  procurementApi,
  uploadFile,
  type Asset,
  type AssetStory,
  type DeviceCondition,
  type DeviceRequest,
  type LifecycleAsset,
  type LifecycleSettings,
  type StockTake,
  type StockTakeRow,
  type WorkspacePerson,
} from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { qrSvg } from '../../lib/qr';
import { holdsCompanyData } from '../../lib/modulePickLists';
import { APP_NAME } from '../../brand';

/** Device lifecycle (AUT-211): requests, handovers, repairs, disposal, stock-takes and asset labels. */

type Tab = 'requests' | 'handovers' | 'repairs' | 'disposals' | 'stock' | 'settings';
const CONDITIONS: DeviceCondition[] = ['new', 'good', 'fair', 'damaged', 'not_working'];
const DISPOSAL_METHODS = ['sold', 'scrapped', 'recycled', 'donated', 'returned_to_vendor', 'lost', 'stolen'];
const TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  pending_approval: 'amber', approved: 'blue', ordering: 'blue', fulfilled: 'green', rejected: 'red', cancelled: 'slate',
  pending: 'amber', in_stock: 'blue', assigned: 'green', in_repair: 'amber', retired: 'slate', disposed: 'slate', open: 'amber', closed: 'green',
};
const STOCK_KEY = 'atrium.openStockTake';
const named = (v: unknown, fallback = '—') => (v && typeof v === 'object' && 'name' in (v as object) ? String((v as { name: string }).name) : fallback);
const tagOf = (v: unknown) => (v && typeof v === 'object' && 'assetTag' in (v as object) ? `${(v as { name: string }).name} (${(v as { assetTag: string }).assetTag})` : '—');
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { _id: string })._id) : v ? String(v) : '');
const day = (v?: string) => (v ? formatDateDDMMYYYY(v) : '—');
const labelUrl = (tag: string) => `${window.location.origin}/assets/tag/${encodeURIComponent(tag)}`;

function ConditionSelect({ value, onChange }: { value: string; onChange: (v: DeviceCondition) => void }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value as DeviceCondition)}>
      {CONDITIONS.map((c) => <option key={c} value={c}>{c.replace('_', ' ')}</option>)}
    </Select>
  );
}

function useInStock() {
  const { token } = useAuth();
  const [list, setList] = useState<Asset[]>([]);
  useEffect(() => {
    if (token) void assetsApi.list(token, { status: 'in_stock' }).then((r) => r.success && r.data && setList(r.data));
  }, [token]);
  return list;
}

// ── One asset: history and actions ─────────────────────────────────────────

function LabelModal({ asset, onClose }: { asset: { assetTag: string; name: string }; onClose: () => void }) {
  const svg = useMemo(() => qrSvg(labelUrl(asset.assetTag), { scale: 4 }), [asset.assetTag]);
  const print = () => {
    const w = window.open('', '_blank', 'width=420,height=520');
    if (!w) return;
    w.document.write(`<html><head><title>${asset.assetTag}</title></head><body style="font-family:sans-serif;text-align:center;margin:24px">${svg}<div style="font-size:20px;font-weight:700;margin-top:8px">${asset.assetTag}</div><div style="font-size:12px">${asset.name.replace(/[<>&]/g, '')}</div><script>window.onload=()=>window.print()</script></body></html>`);
    w.document.close();
  };
  return (
    <Modal title={`Label for ${asset.assetTag}`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Close</GhostButton><PrimaryButton onClick={print}>Print label</PrimaryButton></>}>
      <div className="flex flex-col items-center gap-2">
        <div className="rounded-lg bg-white p-2" dangerouslySetInnerHTML={{ __html: svg }} />
        <div className="text-lg font-bold">{asset.assetTag}</div>
        <p className="text-xs text-[color:var(--text-muted)] text-center">Scanning it with a phone opens this device in {APP_NAME}, to check it out, check it in or count it in a stock-take.</p>
      </div>
    </Modal>
  );
}

function AssetPanel({ story, onChanged, people, onClose }: { story: AssetStory; onChanged: (s: AssetStory) => void; people: WorkspacePerson[]; onClose?: () => void }) {
  const { token } = useAuth();
  const inStock = useInStock();
  const [action, setAction] = useState<'' | 'out' | 'in' | 'repair' | 'dispose' | 'label'>('');
  const [d, setD] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const a = story.asset;
  const openRepair = story.repairs.find((r) => r.status === 'open');
  const set = (k: string, v: unknown) => setD((x) => ({ ...x, [k]: v }));
  const run = async (fn: () => Promise<{ success: boolean; data?: AssetStory; message?: string }>) => {
    setBusy(true);
    setError('');
    const r = await fn();
    setBusy(false);
    if (r.success && r.data) {
      onChanged(r.data);
      setAction('');
      setD({});
    } else setError(r.message ?? 'Could not save');
  };
  const uploadCert = async (files: FileList | null) => {
    if (!token || !files?.[0]) return;
    setBusy(true);
    const r = await uploadFile(files[0], token);
    setBusy(false);
    if (r.success && r.data) set('wipeCertificateUrl', r.data.url);
    else setError(r.message ?? 'Upload failed');
  };
  const disposed = a.status === 'disposed';
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{a.name} <span className="text-[color:var(--text-muted)]">({a.assetTag})</span></h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            {a.category} · <StatusPill label={a.status} tone={TONE[a.status]} /> {a.assignedUserId ? `· with ${named(a.assignedUserId)}` : ''} {a.location ? `· ${a.location}` : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!disposed && a.status === 'in_stock' && <GhostButton onClick={() => setAction('out')}>Check out</GhostButton>}
          {a.status === 'assigned' && <GhostButton onClick={() => setAction('in')}>Check in</GhostButton>}
          {!disposed && a.status !== 'in_repair' && a.status !== 'retired' && <GhostButton onClick={() => setAction('repair')}>Send for repair</GhostButton>}
          {(a.status === 'in_stock' || a.status === 'retired') && a.disposal?.status !== 'pending' && <GhostButton onClick={() => setAction('dispose')}>Dispose</GhostButton>}
          <GhostButton onClick={() => setAction('label')}>Label</GhostButton>
          {onClose && <GhostButton onClick={onClose}>Close</GhostButton>}
        </div>
      </div>

      {a.capitalisedCost ? (
        <p className="text-xs">
          Capitalised {day(a.capitalisedOn)} at {a.capitalisedCost.toFixed(2)} {a.currency}. Depreciation {(a.accumulatedDepreciation ?? 0).toFixed(2)}
          {a.depreciatedThrough ? ` through ${a.depreciatedThrough}` : ''}, book value <b>{(a.capitalisedCost - (a.accumulatedDepreciation ?? 0)).toFixed(2)} {a.currency}</b>.
        </p>
      ) : null}
      {a.disposal && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] px-4 py-3 text-sm space-y-1">
          <div>
            Disposal: <StatusPill label={a.disposal.status} tone={TONE[a.disposal.status] ?? 'slate'} /> {a.disposal.method.replace(/_/g, ' ')}
            {a.disposal.party ? ` to ${a.disposal.party}` : ''} {a.disposal.value ? `for ${a.disposal.value} ${a.disposal.currency ?? ''}` : ''} on {day(a.disposal.disposedOn)}
          </div>
          <div className="text-xs text-[color:var(--text-muted)]">
            Asked by {named(a.disposal.requestedBy)}{a.disposal.approvedBy ? `, decided by ${named(a.disposal.approvedBy)} on ${day(a.disposal.approvedAt)}` : ''}{a.disposal.decisionNote ? `: ${a.disposal.decisionNote}` : ''}
          </div>
          {a.disposal.gainOrLoss !== undefined && a.disposal.gainOrLoss !== null ? (
            <div className="text-xs">{a.disposal.gainOrLoss >= 0 ? 'Gain' : 'Loss'} on disposal posted: {Math.abs(a.disposal.gainOrLoss).toFixed(2)} {a.currency}</div>
          ) : a.disposal.postingNote ? (
            <div className="text-xs text-amber-500">{a.disposal.postingNote}</div>
          ) : null}
          {a.disposal.wipeCertificateUrl ? (
            <a href={a.disposal.wipeCertificateUrl} target="_blank" rel="noreferrer" className="text-xs text-[color:var(--accent)] hover:underline">Data-wipe certificate</a>
          ) : a.disposal.wipeNotNeededReason ? (
            <span className="text-xs">No wipe certificate: {a.disposal.wipeNotNeededReason}</span>
          ) : null}
        </div>
      )}

      {openRepair && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-2">
          <span>
            In repair with {named(openRepair.vendorAccountId, openRepair.vendorName ?? 'vendor')} since {day(openRepair.sentAt)}
            {openRepair.expectedReturn ? `, back by ${day(openRepair.expectedReturn)}` : ''}{openRepair.ticketRef ? `, ticket ${openRepair.ticketRef}` : ''}
            {openRepair.loanerAssetId ? `. Loaner: ${tagOf(openRepair.loanerAssetId)}` : ''}
          </span>
          <GhostButton onClick={() => { setAction(''); setD({ repairId: openRepair._id, currency: a.currency, fixed: true }); setAction('repair'); }}>Close repair</GhostButton>
        </div>
      )}

      <div>
        <h3 className="text-xs font-semibold text-[color:var(--text-muted)] mb-1">Handovers</h3>
        {story.handovers.length === 0 ? (
          <p className="text-xs text-[color:var(--text-muted)]">Never handed to anyone.</p>
        ) : (
          <table className="w-full text-xs">
            <thead className="text-left text-[color:var(--text-muted)]">
              <tr><th className="py-1">Person</th><th>Out</th><th>Signed for</th><th>Back</th></tr>
            </thead>
            <tbody>
              {story.handovers.map((h) => (
                <tr key={h._id} className="border-t border-[color:var(--border-subtle)] align-top">
                  <td className="py-1">{named(h.userId)}</td>
                  <td>{day(h.handedOverAt)} as {h.conditionOut.replace('_', ' ')}</td>
                  <td>
                    {h.acknowledgedAt ? `${day(h.acknowledgedAt)} as ${h.conditionAcknowledged?.replace('_', ' ')}${h.policyVersion ? `, policy v${h.policyVersion}` : ''}` : <StatusPill label="waiting" tone="amber" />}
                    {h.acknowledgeNote ? <div className="text-[color:var(--text-muted)]">{h.acknowledgeNote}</div> : null}
                    {(h.photoUrls ?? []).map((u, i) => <a key={u} href={u} target="_blank" rel="noreferrer" className="mr-1 text-[color:var(--accent)]">photo {i + 1}</a>)}
                  </td>
                  <td>{h.returnedAt ? `${day(h.returnedAt)}${h.conditionIn ? ` as ${h.conditionIn.replace('_', ' ')}` : ''}${h.noteIn ? `, ${h.noteIn}` : ''}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {story.repairs.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold text-[color:var(--text-muted)] mb-1">Repairs</h3>
          <ul className="text-xs space-y-1">
            {story.repairs.map((r) => (
              <li key={r._id}>
                {day(r.sentAt)} to {named(r.vendorAccountId, r.vendorName ?? 'vendor')}{r.ticketRef ? ` (${r.ticketRef})` : ''}: {r.status === 'open' ? 'open' : `back ${day(r.returnedAt)}${r.cost ? `, cost ${r.cost} ${r.currency ?? ''}` : ''}${r.outcome ? `, ${r.outcome}` : ''}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      {action === 'label' && <LabelModal asset={a} onClose={() => setAction('')} />}
      {action === 'out' && (
        <Modal title={`Check out ${a.assetTag}`} onClose={() => setAction('')} footer={<PrimaryButton disabled={busy || !d.userId} onClick={() => token && void run(() => lifecycleApi.checkOut(a._id, { userId: String(d.userId), condition: (d.condition as DeviceCondition) ?? 'good', note: String(d.note ?? '') }, token))}>Hand over</PrimaryButton>}>
          <Field label="To"><Select value={String(d.userId ?? '')} onChange={(e) => set('userId', e.target.value)}><option value="">Choose a person</option>{people.map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}</Select></Field>
          <Field label="Condition"><ConditionSelect value={String(d.condition ?? 'good')} onChange={(v) => set('condition', v)} /></Field>
          <Field label="Note"><TextInput value={String(d.note ?? '')} onChange={(e) => set('note', e.target.value)} /></Field>
          <p className="text-xs text-[color:var(--text-muted)]">They are asked in Me to sign for it.</p>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
      {action === 'in' && (
        <Modal title={`Check in ${a.assetTag}`} onClose={() => setAction('')} footer={<PrimaryButton disabled={busy} onClick={() => token && void run(() => lifecycleApi.checkIn(a._id, { condition: (d.condition as DeviceCondition) ?? 'good', note: String(d.note ?? '') }, token))}>Check in</PrimaryButton>}>
          <Field label="Condition it came back in"><ConditionSelect value={String(d.condition ?? 'good')} onChange={(v) => set('condition', v)} /></Field>
          <Field label="Note"><TextInput value={String(d.note ?? '')} onChange={(e) => set('note', e.target.value)} /></Field>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
      {action === 'repair' && !d.repairId && (
        <Modal title={`Send ${a.assetTag} for repair`} onClose={() => setAction('')} footer={<PrimaryButton disabled={busy} onClick={() => token && void run(() => lifecycleApi.startRepair(a._id, d, token))}>Send</PrimaryButton>}>
          <Field label="Repair vendor"><TextInput value={String(d.vendorName ?? '')} onChange={(e) => set('vendorName', e.target.value)} /></Field>
          <Field label="Their ticket or job number"><TextInput value={String(d.ticketRef ?? '')} onChange={(e) => set('ticketRef', e.target.value)} /></Field>
          <Field label="Problem"><TextArea rows={2} value={String(d.problem ?? '')} onChange={(e) => set('problem', e.target.value)} /></Field>
          <Field label="Expected back"><TextInput type="date" value={String(d.expectedReturn ?? '')} onChange={(e) => set('expectedReturn', e.target.value)} /></Field>
          {a.assignedUserId && (
            <Field label={`Loaner for ${named(a.assignedUserId)}`}>
              <Select value={String(d.loanerAssetId ?? '')} onChange={(e) => set('loanerAssetId', e.target.value)}>
                <option value="">No loaner</option>
                {inStock.filter((x) => x._id !== a._id).map((x) => <option key={x._id} value={x._id}>{x.name} ({x.assetTag})</option>)}
              </Select>
            </Field>
          )}
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
      {action === 'repair' && Boolean(d.repairId) && (
        <Modal title={`Close the repair of ${a.assetTag}`} onClose={() => setAction('')} footer={<PrimaryButton disabled={busy} onClick={() => token && void run(() => lifecycleApi.closeRepair(String(d.repairId), d, token))}>Close repair</PrimaryButton>}>
          <Field label="Cost (booked as an expense)"><TextInput type="number" min={0} value={String(d.cost ?? '')} onChange={(e) => set('cost', e.target.value)} /></Field>
          <Field label="Currency"><TextInput value={String(d.currency ?? '')} onChange={(e) => set('currency', e.target.value.toUpperCase())} /></Field>
          <Field label="What was done"><TextArea rows={2} value={String(d.outcome ?? '')} onChange={(e) => set('outcome', e.target.value)} /></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.fixed !== false} onChange={(e) => set('fixed', e.target.checked)} /> Fixed (untick if it is beyond repair: it will be retired)</label>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
      {action === 'dispose' && (
        <Modal title={`Dispose of ${a.assetTag}`} onClose={() => setAction('')} footer={<PrimaryButton disabled={busy || !d.method} onClick={() => token && void run(() => lifecycleApi.dispose(a._id, d, token))}>Ask for approval</PrimaryButton>}>
          <Field label="How"><Select value={String(d.method ?? '')} onChange={(e) => set('method', e.target.value)}><option value="">Choose</option>{DISPOSAL_METHODS.map((m) => <option key={m} value={m}>{m.replace(/_/g, ' ')}</option>)}</Select></Field>
          <Field label="Buyer, recycler or charity"><TextInput value={String(d.party ?? '')} onChange={(e) => set('party', e.target.value)} /></Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Value received"><TextInput type="number" min={0} value={String(d.value ?? '')} onChange={(e) => set('value', e.target.value)} /></Field>
            <Field label="Currency"><TextInput value={String(d.currency ?? a.currency ?? '')} onChange={(e) => set('currency', e.target.value.toUpperCase())} /></Field>
          </div>
          <Field label="Date"><TextInput type="date" value={String(d.disposedOn ?? '')} onChange={(e) => set('disposedOn', e.target.value)} /></Field>
          <Field label={`Data-wipe certificate${holdsCompanyData(a.category) && !['lost', 'stolen'].includes(String(d.method)) ? ' (needed for this device)' : ''}`}>
            <input type="file" accept="application/pdf,image/*" onChange={(e) => void uploadCert(e.target.files)} className="text-xs" />
            {Boolean(d.wipeCertificateUrl) && <span className="text-xs text-green-500">Uploaded</span>}
          </Field>
          <Field label="Notes"><TextArea rows={2} value={String(d.notes ?? '')} onChange={(e) => set('notes', e.target.value)} /></Field>
          <p className="text-xs text-[color:var(--text-muted)]">Someone else with inventory rights approves it. The device is then kept as disposed, for audit.</p>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
    </div>
  );
}

// ── Tabs ───────────────────────────────────────────────────────────────────

function RequestsTab({ focus }: { focus: string | null }) {
  const { token } = useAuth();
  const inStock = useInStock();
  const [rows, setRows] = useState<DeviceRequest[]>([]);
  const [vendors, setVendors] = useState<Array<{ _id: string; name: string }>>([]);
  const [acting, setActing] = useState<{ r: DeviceRequest; kind: 'fulfil' | 'order' } | null>(null);
  const [d, setD] = useState<Record<string, unknown>>({});
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (token) void lifecycleApi.requests(token).then((r) => r.success && r.data && setRows(r.data));
  }, [token]);
  useEffect(load, [load]);
  useEffect(() => {
    if (token) void procurementApi.listVendors(token).then((r) => r.success && r.data && setVendors(r.data.map((v) => ({ _id: v._id, name: v.name }))));
  }, [token]);
  const save = async () => {
    if (!token || !acting) return;
    const r = acting.kind === 'fulfil' ? await lifecycleApi.fulfil(acting.r._id, d as never, token) : await lifecycleApi.order(acting.r._id, d, token);
    if (r.success) {
      setActing(null);
      setD({});
      load();
    } else setError(r.message ?? 'Could not save');
  };
  return (
    <div className="space-y-2">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]">
          <tr><th className="py-1">Request</th><th>Person</th><th>Type</th><th>Why</th><th>Urgency</th><th>Status</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r._id} className={`border-t border-[color:var(--border-subtle)] align-top ${focus === r._id ? 'bg-[color:var(--accent)]/5' : ''}`}>
              <td className="py-1.5">{r.number}</td>
              <td>{named(r.requesterId)}</td>
              <td>{r.category}</td>
              <td className="max-w-xs">{r.reason}</td>
              <td>{r.urgency}</td>
              <td>
                <StatusPill label={r.status} tone={TONE[r.status]} />
                {r.assetId ? <div className="text-xs">{tagOf(r.assetId)}</div> : null}
                {r.purchaseOrderId && typeof r.purchaseOrderId === 'object' ? <Link to="/procurement/orders" className="text-xs text-[color:var(--accent)]">{r.purchaseOrderId.poNumber} ({r.purchaseOrderId.status})</Link> : null}
              </td>
              <td className="text-right whitespace-nowrap">
                {['approved', 'ordering'].includes(r.status) && <GhostButton onClick={() => { setActing({ r, kind: 'fulfil' }); setD({ condition: 'new' }); }}>Give from stock</GhostButton>}
                {r.status === 'approved' && <GhostButton onClick={() => { setActing({ r, kind: 'order' }); setD({ quantity: 1 }); }}>Order one</GhostButton>}
                {r.status === 'pending_approval' && <Link to="/approvals" className="text-xs text-[color:var(--accent)]">In Approvals</Link>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No device requests yet. People ask for devices from Me, under My assets.</p>}
      {acting?.kind === 'fulfil' && (
        <Modal title={`Give ${acting.r.number} a device`} onClose={() => setActing(null)} footer={<PrimaryButton disabled={!d.assetId} onClick={() => void save()}>Hand over</PrimaryButton>}>
          <Field label="Device in stock">
            <Select value={String(d.assetId ?? '')} onChange={(e) => setD({ ...d, assetId: e.target.value })}>
              <option value="">Choose</option>
              {inStock.filter((x) => x.category === acting.r.category).concat(inStock.filter((x) => x.category !== acting.r.category)).map((x) => <option key={x._id} value={x._id}>{x.name} ({x.assetTag}, {x.category})</option>)}
            </Select>
          </Field>
          <Field label="Condition"><ConditionSelect value={String(d.condition ?? 'new')} onChange={(v) => setD({ ...d, condition: v })} /></Field>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
      {acting?.kind === 'order' && (
        <Modal title={`Order for ${acting.r.number}`} onClose={() => setActing(null)} footer={<PrimaryButton disabled={!d.vendorAccountId} onClick={() => void save()}>Make draft purchase order</PrimaryButton>}>
          <Field label="Vendor">
            <Select value={String(d.vendorAccountId ?? '')} onChange={(e) => setD({ ...d, vendorAccountId: e.target.value })}>
              <option value="">Choose</option>
              {vendors.map((v) => <option key={v._id} value={v._id}>{v.name}</option>)}
            </Select>
          </Field>
          <Field label="Item"><TextInput value={String(d.description ?? '')} placeholder={`${acting.r.category} for ${acting.r.number}`} onChange={(e) => setD({ ...d, description: e.target.value })} /></Field>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Quantity"><TextInput type="number" min={1} value={String(d.quantity ?? 1)} onChange={(e) => setD({ ...d, quantity: e.target.value })} /></Field>
            <Field label="Unit price"><TextInput type="number" min={0} value={String(d.unitPrice ?? '')} onChange={(e) => setD({ ...d, unitPrice: e.target.value })} /></Field>
            <Field label="Currency"><TextInput value={String(d.currency ?? '')} onChange={(e) => setD({ ...d, currency: e.target.value.toUpperCase() })} /></Field>
          </div>
          <p className="text-xs text-[color:var(--text-muted)]">This makes a draft for procurement to complete and send. When the device arrives, give it from stock here.</p>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
    </div>
  );
}

function HandoversTab({ open }: { open: (id: string) => void }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof lifecycleApi.handovers>>['data']>([]);
  const [waitingOnly, setWaitingOnly] = useState(true);
  useEffect(() => {
    if (token) void lifecycleApi.handovers(token, waitingOnly ? { unacknowledged: true } : { open: true }).then((r) => r.success && setRows(r.data ?? []));
  }, [token, waitingOnly]);
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={waitingOnly} onChange={(e) => setWaitingOnly(e.target.checked)} /> Only devices not signed for yet</label>
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Device</th><th>Person</th><th>Handed over</th><th>Signed for</th></tr></thead>
        <tbody>
          {(rows ?? []).map((h) => (
            <tr key={h._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5"><button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => open(idOf(h.assetId))}>{tagOf(h.assetId)}</button></td>
              <td>{named(h.userId)}</td>
              <td>{day(h.handedOverAt)}</td>
              <td>{h.acknowledgedAt ? day(h.acknowledgedAt) : <StatusPill label="waiting" tone="amber" />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RepairsTab({ open }: { open: (id: string) => void }) {
  const { token } = useAuth();
  const [rows, setRows] = useState<Awaited<ReturnType<typeof lifecycleApi.repairs>>['data']>([]);
  useEffect(() => {
    if (token) void lifecycleApi.repairs(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <table className="w-full text-sm">
      <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Device</th><th>Vendor</th><th>Ticket</th><th>Sent</th><th>Expected back</th><th>Loaner</th><th>Status</th><th>Cost</th></tr></thead>
      <tbody>
        {(rows ?? []).map((r) => (
          <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
            <td className="py-1.5"><button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => open(idOf(r.assetId))}>{tagOf(r.assetId)}</button></td>
            <td>{named(r.vendorAccountId, r.vendorName ?? '—')}</td>
            <td>{r.ticketRef ?? '—'}</td>
            <td>{day(r.sentAt)}</td>
            <td className={r.status === 'open' && r.expectedReturn && r.expectedReturn.slice(0, 10) < today ? 'text-red-400' : ''}>{day(r.expectedReturn)}</td>
            <td>{r.loanerAssetId ? tagOf(r.loanerAssetId) : '—'}</td>
            <td><StatusPill label={r.status} tone={TONE[r.status]} /></td>
            <td>{r.cost ? `${r.cost} ${r.currency ?? ''}` : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DisposalsTab({ open }: { open: (id: string) => void }) {
  const { token, user } = useAuth();
  const [rows, setRows] = useState<LifecycleAsset[]>([]);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (token) void lifecycleApi.disposals(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  const decide = async (a: LifecycleAsset, decision: 'approve' | 'reject') => {
    if (!token) return;
    const note = decision === 'reject' ? window.prompt('Why is this disposal rejected?') ?? '' : '';
    if (decision === 'reject' && !note.trim()) return;
    const r = await lifecycleApi.decideDisposal(a._id, decision, note, token);
    if (!r.success) setError(r.message ?? 'Could not decide');
    load();
  };
  return (
    <div className="space-y-2">
      {error && <p className="text-sm text-red-400">{error}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Device</th><th>Method</th><th>To</th><th>Value</th><th>Wipe certificate</th><th>Status</th><th /></tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5"><button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => open(a._id)}>{a.name} ({a.assetTag})</button></td>
              <td>{a.disposal?.method.replace(/_/g, ' ')}</td>
              <td>{a.disposal?.party ?? '—'}</td>
              <td>{a.disposal?.value ? `${a.disposal.value} ${a.disposal.currency ?? ''}` : '—'}</td>
              <td>{a.disposal?.wipeCertificateUrl ? <a href={a.disposal.wipeCertificateUrl} target="_blank" rel="noreferrer" className="text-[color:var(--accent)]">View</a> : a.disposal?.wipeNotNeededReason ?? '—'}</td>
              <td><StatusPill label={a.disposal?.status ?? ''} tone={TONE[a.disposal?.status ?? ''] ?? 'slate'} /></td>
              <td className="text-right whitespace-nowrap">
                {a.disposal?.status === 'pending' && idOf(a.disposal.requestedBy) !== user?.id && (
                  <>
                    <GhostButton onClick={() => void decide(a, 'reject')}>Reject</GhostButton>
                    <PrimaryButton onClick={() => void decide(a, 'approve')}>Approve</PrimaryButton>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Scanning works by typing the tag, a barcode scanner (it types), or the camera where the browser can read QR codes. */
function ScanBox({ onTag }: { onTag: (tag: string) => void }) {
  const [text, setText] = useState('');
  const [camera, setCamera] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const Detector = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => { detect: (v: HTMLVideoElement) => Promise<Array<{ rawValue: string }>> } }).BarcodeDetector;
  useEffect(() => {
    if (!camera || !Detector || !video.current) return;
    let stream: MediaStream | null = null;
    let stop = false;
    let last = '';
    const detector = new Detector({ formats: ['qr_code'] });
    void navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(async (s) => {
      stream = s;
      if (!video.current) return;
      video.current.srcObject = s;
      await video.current.play();
      while (!stop) {
        const found = await detector.detect(video.current).catch(() => []);
        if (found[0] && found[0].rawValue !== last) {
          last = found[0].rawValue;
          onTag(last);
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    }).catch(() => setCamera(false));
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [camera, Detector, onTag]);
  return (
    <div className="space-y-2">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) { onTag(text.trim()); setText(''); } }}>
        <TextInput autoFocus placeholder="Scan a label or type a tag" value={text} onChange={(e) => setText(e.target.value)} />
        <GhostButton type="submit">Count</GhostButton>
        {Detector && <GhostButton type="button" onClick={() => setCamera(!camera)}>{camera ? 'Stop camera' : 'Use camera'}</GhostButton>}
      </form>
      {camera && <video ref={video} className="w-full max-w-sm rounded-lg" muted playsInline />}
    </div>
  );
}

function StockTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<StockTakeRow[]>([]);
  const [current, setCurrent] = useState<StockTake | null>(null);
  const [form, setForm] = useState({ name: '', location: '' });
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    if (token) void lifecycleApi.stockTakes(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  const openOne = (id: string) => token && void lifecycleApi.stockTake(id, token).then((r) => r.success && r.data && setCurrent(r.data));
  const start = async () => {
    if (!token) return;
    const r = await lifecycleApi.startStockTake(form, token);
    if (r.success && r.data) {
      setCurrent(r.data);
      localStorage.setItem(STOCK_KEY, JSON.stringify({ id: r.data._id, name: r.data.name }));
      load();
    } else setMsg(r.message ?? 'Could not start');
  };
  const scan = useCallback(async (tag: string) => {
    if (!token || !current) return;
    const r = await lifecycleApi.scan(current._id, tag, token);
    if (r.success && r.data) {
      setCurrent(r.data.stockTake);
      setMsg(r.data.known ? `${r.data.asset?.assetTag} ${r.data.alreadyScanned ? 'was already counted' : 'counted'}` : `${r.data.tag} is not in the inventory`);
    } else setMsg(r.message ?? 'Could not count it');
  }, [token, current]);
  const close = async () => {
    if (!token || !current || !window.confirm('Close this stock-take? Devices not scanned are listed as missing.')) return;
    const r = await lifecycleApi.closeStockTake(current._id, token);
    if (r.success && r.data) setCurrent(r.data);
    localStorage.removeItem(STOCK_KEY);
    load();
  };
  const list = (title: string, items: StockTake['found'], tone: 'green' | 'red' | 'amber') =>
    items.length > 0 && (
      <div>
        <h3 className="text-xs font-semibold mb-1"><StatusPill label={`${title}: ${items.length}`} tone={tone} /></h3>
        <ul className="text-xs grid sm:grid-cols-2 gap-x-4">
          {items.map((a) => <li key={a._id}>{a.name} ({a.assetTag}){a.assignedUserId ? `, with ${a.assignedUserId.name}` : ''}{a.location ? `, ${a.location}` : ''}</li>)}
        </ul>
      </div>
    );
  return (
    <div className="space-y-4">
      {!current && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Name"><TextInput value={form.name} placeholder="Kochi office, December" onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
          <Field label="Location (optional)"><TextInput value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Field>
          <PrimaryButton onClick={() => void start()}>Start stock-take</PrimaryButton>
        </div>
      )}
      {current && (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{current.name}{current.location ? ` · ${current.location}` : ''} <StatusPill label={current.status} tone={TONE[current.status]} /></h2>
            <div className="flex gap-2">
              {current.status === 'open' && <PrimaryButton onClick={() => void close()}>Close and list missing</PrimaryButton>}
              <GhostButton onClick={() => setCurrent(null)}>Back</GhostButton>
            </div>
          </div>
          <p className="text-xs text-[color:var(--text-muted)]">{current.found.length} of {current.expected} expected devices counted.</p>
          {current.status === 'open' && <ScanBox onTag={(t) => void scan(t)} />}
          {msg && <p className="text-xs">{msg}</p>}
          {list(current.status === 'open' ? 'Not counted yet' : 'Missing', current.missing, current.status === 'open' ? 'amber' : 'red')}
          {list('Counted', current.found, 'green')}
          {list('Not expected here', current.unexpected, 'amber')}
          {current.unknownTags.length > 0 && <p className="text-xs">Tags not in the inventory: {current.unknownTags.join(', ')}</p>}
        </div>
      )}
      {!current && (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Stock-take</th><th>Started</th><th>Expected</th><th>Scanned</th><th>Missing</th><th>Status</th></tr></thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5"><button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => openOne(s._id)}>{s.name}</button>{s.location ? ` · ${s.location}` : ''}</td>
                <td>{day(s.createdAt)}</td>
                <td>{s.expected}</td>
                <td>{s.scanned}</td>
                <td>{s.missing ?? '—'}</td>
                <td><StatusPill label={s.status} tone={TONE[s.status]} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function SettingsTab() {
  const { token } = useAuth();
  const [s, setS] = useState<LifecycleSettings | null>(null);
  const [policies, setPolicies] = useState<Array<{ _id: string; title: string }>>([]);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (!token) return;
    void lifecycleApi.settings(token).then((r) => r.success && r.data && setS(r.data));
    void documentsApi.list(token, { kind: 'policy' }).then((r) => r.success && setPolicies(((r.data ?? []) as Array<{ _id: string; title: string }>).map((p) => ({ _id: p._id, title: p.title }))));
  }, [token]);
  if (!s) return null;
  const save = async (body: Partial<LifecycleSettings>) => {
    if (!token) return;
    const r = await lifecycleApi.saveSettings(body, token);
    if (r.success && r.data) {
      setS(r.data);
      setMsg('Saved');
    } else setMsg(r.message ?? 'Could not save');
  };
  return (
    <div className="space-y-3 max-w-lg">
      <Field label="Acceptable-use policy people accept when they sign for a device">
        <Select value={s.acceptableUsePolicyId ?? ''} onChange={(e) => void save({ acceptableUsePolicyId: e.target.value || null })}>
          <option value="">None</option>
          {policies.map((p) => <option key={p._id} value={p._id}>{p.title}</option>)}
        </Select>
      </Field>
      <Field label="Expense category for repair costs">
        <TextInput defaultValue={s.repairExpenseCategory} onBlur={(e) => e.target.value !== s.repairExpenseCategory && void save({ repairExpenseCategory: e.target.value })} />
      </Field>
      {msg && <p className="text-xs">{msg}</p>}
    </div>
  );
}

export default function Lifecycle() {
  const { token } = useAuth();
  const params = new URLSearchParams(window.location.search);
  const [tab, setTab] = useState<Tab>((params.get('tab') as Tab) ?? 'requests');
  const [story, setStory] = useState<AssetStory | null>(null);
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  const [lookup, setLookup] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (token) void coreApi.people(token).then((r) => r.success && r.data && setPeople(r.data));
  }, [token]);
  const openAsset = useCallback((id: string) => {
    if (token && id) void lifecycleApi.history(id, token).then((r) => (r.success && r.data ? setStory(r.data) : setError(r.message ?? 'Not found')));
  }, [token]);
  useEffect(() => {
    const a = new URLSearchParams(window.location.search).get('asset');
    if (a) openAsset(a);
  }, [openAsset]);
  const find = async () => {
    if (!token || !lookup.trim()) return;
    setError('');
    const r = await lifecycleApi.byTag(lookup.trim(), token);
    if (r.success && r.data) setStory(r.data);
    else setError(r.message ?? 'Not found');
  };
  return (
    <SectionPage
      title="Device lifecycle"
      subtitle="Requests from Me, handovers people sign for, repairs, disposal with a data-wipe record, and stock-takes by scanning asset labels."
      toolbar={
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void find(); }}>
          <TextInput placeholder="Asset tag" value={lookup} onChange={(e) => setLookup(e.target.value)} />
          <GhostButton type="submit">Open</GhostButton>
        </form>
      }
    >
      {error && <p className="text-sm text-red-400">{error}</p>}
      {story && <AssetPanel story={story} people={people} onChanged={setStory} onClose={() => setStory(null)} />}
      <div className="flex flex-wrap gap-2 text-xs">
        {([['requests', 'Requests'], ['handovers', 'Handovers'], ['repairs', 'Repairs'], ['disposals', 'Disposals'], ['stock', 'Stock-takes'], ['settings', 'Settings']] as const).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-full px-3 py-1 ${tab === k ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)]'}`}>{l}</button>
        ))}
      </div>
      {tab === 'requests' && <RequestsTab focus={params.get('request')} />}
      {tab === 'handovers' && <HandoversTab open={openAsset} />}
      {tab === 'repairs' && <RepairsTab open={openAsset} />}
      {tab === 'disposals' && <DisposalsTab open={openAsset} />}
      {tab === 'stock' && <StockTab />}
      {tab === 'settings' && <SettingsTab />}
    </SectionPage>
  );
}

/** What a label's QR code opens: the device, and a button to count it in the stock-take open on this browser. */
export function AssetByTag() {
  const { tag = '' } = useParams<{ tag: string }>();
  const { token } = useAuth();
  const navigate = useNavigate();
  const [story, setStory] = useState<AssetStory | null>(null);
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const open = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem(STOCK_KEY) ?? 'null') as { id: string; name: string } | null;
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    if (!token) return;
    void lifecycleApi.byTag(tag, token).then((r) => (r.success && r.data ? setStory(r.data) : setError(r.message ?? 'Not found')));
    void coreApi.people(token).then((r) => r.success && r.data && setPeople(r.data));
  }, [token, tag]);
  const count = async () => {
    if (!token || !open) return;
    const r = await lifecycleApi.scan(open.id, tag, token);
    setMsg(r.success && r.data ? (r.data.alreadyScanned ? 'Already counted' : `Counted in ${open.name}`) : r.message ?? 'Could not count it');
  };
  return (
    <SectionPage title={`Asset ${tag}`} toolbar={<GhostButton onClick={() => navigate('/assets/lifecycle')}>Device lifecycle</GhostButton>}>
      {error && <p className="text-sm text-red-400">{error}</p>}
      {open && story && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <PrimaryButton onClick={() => void count()}>Count in {open.name}</PrimaryButton>
          {msg && <span>{msg}</span>}
        </div>
      )}
      {story && <AssetPanel story={story} people={people} onChanged={setStory} />}
    </SectionPage>
  );
}
