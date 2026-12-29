import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { assetsApi, coreApi, discoveryApi } from '../../lib/api';
import type { Asset, AssetLicense, AssetMove, WorkspacePerson } from '../../lib/api';
import { ExportButton, Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { PersonSelect, toPeople } from '../../components/people';
import { money, nameOf } from '../../components/moduleFormat';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import RecordLinksDrawer from '../../components/RecordLinksDrawer';
import { useRecordLinksParam } from '../../hooks/useRecordLinksParam';
import { baseCurrency } from '../../lib/workspaceDefaults';
import { allAssetCategories, assetCategories, choiceLabel, hasNetworkDetails } from '../../lib/modulePickLists';
import { InstalledSoftwareEditor, SoftwareSummary } from './InstalledSoftware';

const assetStatusTone: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  in_stock: 'blue', assigned: 'green', in_repair: 'amber', retired: 'slate', disposed: 'slate',
  active: 'green', expired: 'red', cancelled: 'slate',
};

function tableWrap(children: React.ReactNode) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
      <table className="w-full text-sm">{children}</table>
    </div>
  );
}

/** Active workspace members, for check-out and seats. */
function usePeople(token: string | null | undefined) {
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  useEffect(() => {
    if (token) coreApi.people(token).then((r) => { if (r.success && r.data) setPeople(r.data); });
  }, [token]);
  return people;
}

const MOVE_LABEL: Record<AssetMove['action'], string> = {
  created: 'Added', checked_out: 'Checked out', checked_in: 'Checked in', transferred: 'Transferred',
  repair: 'Sent for repair', retired: 'Retired', disposed: 'Disposed', restored: 'Back in service',
};

type MoveKind = 'check_out' | 'check_in' | 'retire' | 'dispose';

/** Check out, check in, retire or dispose one asset (AUT-205). */
function MoveModal({ asset, kind, people, onClose, onDone }: { asset: Asset; kind: MoveKind; people: WorkspacePerson[]; onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [userId, setUserId] = useState('');
  const [condition, setCondition] = useState('');
  const [note, setNote] = useState('');
  const [toRepair, setToRepair] = useState(false);
  const [method, setMethod] = useState('');
  const [busy, setBusy] = useState(false);
  const holder = nameOf(asset.assignedUserId, '');
  const title = kind === 'check_out' ? (holder ? `Transfer ${asset.assetTag}` : `Check out ${asset.assetTag}`) : kind === 'check_in' ? `Check in ${asset.assetTag}` : kind === 'retire' ? `Retire ${asset.assetTag}` : `Dispose of ${asset.assetTag}`;
  const submit = async () => {
    if (!token) return;
    if (kind === 'check_out' && !userId) return alert('Choose who gets it');
    setBusy(true);
    const res =
      kind === 'check_out' ? await assetsApi.checkOut(asset._id, { userId, condition, note }, token)
      : kind === 'check_in' ? await assetsApi.checkIn(asset._id, { status: toRepair ? 'in_repair' : 'in_stock', condition, note }, token)
      : await assetsApi.retire(asset._id, { dispose: kind === 'dispose', disposalMethod: method, note }, token);
    setBusy(false);
    if (res.success) onDone(); else alert(res.message);
  };
  return (
    <Modal title={title} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={busy} onClick={submit}>Save</PrimaryButton></>}>
      {holder && kind !== 'retire' && kind !== 'dispose' && <p className="text-sm text-[color:var(--text-muted)] mb-3">With {holder} now.</p>}
      {kind === 'check_out' && (
        <Field label="Give it to"><PersonSelect value={userId} onChange={setUserId} people={toPeople(people.filter((p) => p._id !== (typeof asset.assignedUserId === 'object' ? asset.assignedUserId?._id : asset.assignedUserId)))} /></Field>
      )}
      {(kind === 'check_out' || kind === 'check_in') && <Field label="Condition"><TextInput value={condition} placeholder="Good, scratched, new…" onChange={(e) => setCondition(e.target.value)} /></Field>}
      {kind === 'check_in' && (
        <label className="flex items-center gap-2 text-sm mb-3"><input type="checkbox" checked={toRepair} onChange={(e) => setToRepair(e.target.checked)} /> Send for repair instead of back to stock</label>
      )}
      {kind === 'dispose' && <Field label="How it left"><TextInput value={method} placeholder="Sold, recycled, written off…" onChange={(e) => setMethod(e.target.value)} /></Field>}
      <Field label="Note"><TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

/** Who had the asset and when (AUT-205). */
function HistoryModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { token } = useAuth();
  const [asset, setAsset] = useState<Asset | null>(null);
  useEffect(() => {
    if (token) assetsApi.get(id, token).then((r) => { if (r.success && r.data) setAsset(r.data); });
  }, [id, token]);
  return (
    <Modal title={asset ? `${asset.assetTag} · ${asset.name}` : 'History'} onClose={onClose} footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      {!asset ? <ModuleLoader size="block" label="Loading history…" /> : (asset.history ?? []).length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No moves recorded yet.</p>
      ) : (
        <ol className="space-y-3 text-sm">
          {(asset.history ?? []).map((h, i) => (
            <li key={h._id ?? i} className="border-l-2 border-[color:var(--border-subtle)] pl-3">
              <p className="font-medium">{MOVE_LABEL[h.action] ?? h.action}{h.fromUserId ? ` from ${h.fromUserId.name}` : ''}{h.toUserId ? ` to ${h.toUserId.name}` : ''}</p>
              <p className="text-[11px] text-[color:var(--text-muted)]">{new Date(h.at).toLocaleDateString()}{h.by ? ` · by ${h.by.name}` : ''}{h.condition ? ` · ${h.condition}` : ''}</p>
              {h.note && <p className="text-[12px] mt-0.5">{h.note}</p>}
            </li>
          ))}
        </ol>
      )}
    </Modal>
  );
}

/** Asset tag prefix and digits (AUT-203). */
function TagFormatButton() {
  const { token } = useAuth();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ prefix: 'AST-', padding: 4 });
  // AUT-272: how many days before software support ends it shows as ending soon, and the reminder goes.
  const [soonDays, setSoonDays] = useState(90);
  useEffect(() => {
    if (token && open) assetsApi.settings(token).then((r) => { if (r.success && r.data) setForm(r.data); });
    if (token && open) assetsApi.softwareSettings(token).then((r) => { if (r.success && r.data) setSoonDays(r.data.soonDays); });
  }, [token, open]);
  const save = async () => {
    if (!token) return;
    const r = await assetsApi.saveSettings({ assetTagPrefix: form.prefix, assetTagPadding: form.padding }, token);
    if (!r.success) return alert(r.message);
    const s = await assetsApi.saveSoftwareSettings(soonDays, token);
    if (s.success) setOpen(false); else alert(s.message);
  };
  return (
    <>
      <GhostButton onClick={() => setOpen(true)}>Settings</GhostButton>
      {open && (
        <Modal title="Asset settings" onClose={() => setOpen(false)} footer={<><GhostButton onClick={() => setOpen(false)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Prefix"><TextInput value={form.prefix} onChange={(e) => setForm({ ...form, prefix: e.target.value })} /></Field>
            <Field label="Digits"><TextInput type="number" min={1} max={9} value={form.padding} onChange={(e) => setForm({ ...form, padding: Number(e.target.value) })} /></Field>
          </div>
          <p className="text-[12px] text-[color:var(--text-muted)]">Next tags look like {form.prefix}{'1'.padStart(Math.max(1, form.padding || 1), '0')}. Tags already given don't change.</p>
          <div className="mt-3">
            <Field label="Warn this many days before software support ends"><TextInput type="number" min={1} max={730} value={soonDays} onChange={(e) => setSoonDays(Number(e.target.value))} /></Field>
          </div>
        </Modal>
      )}
    </>
  );
}

function AssetList({ title, subtitle, fixedCategory, warrantyMode = false }: { title: string; subtitle: string; fixedCategory?: string; warrantyMode?: boolean }) {
  const [linksId, setLinksId] = useRecordLinksParam('asset');
  const { token } = useAuth();
  const [rows, setRows] = useState<Asset[]>([]);
  const [editing, setEditing] = useState<Partial<Asset> | null>(null);
  const [moving, setMoving] = useState<{ asset: Asset; kind: MoveKind } | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const people = usePeople(token);
  // Warranty & AMC: items still in use whose cover ends within a year, or has already ended (AUT-206).
  const [coverView, setCoverView] = useState<'expiring' | 'expired'>('expiring');
  // AUT-272: assets running software whose support has ended or ends soon.
  const [softwareView, setSoftwareView] = useState<'' | 'ended' | 'ending'>('');
  const [teams, setTeams] = useState<Array<{ _id: string; name: string }>>([]);

  const load = useCallback(() => {
    if (!token) return;
    const params = warrantyMode
      ? coverView === 'expired' ? { warrantyExpired: true, amcExpired: true } : { warrantyWithinDays: 365, amcWithinDays: 365 }
      : { ...(fixedCategory ? { category: fixedCategory } : {}), ...(softwareView ? { software: softwareView } : {}) };
    assetsApi.list(token, params).then((r) => {
      setLoading(false);
      if (r.success && r.data) {
        const firstEnd = (a: Asset) => Math.min(...[a.warrantyExpiry, a.amcExpiry].filter(Boolean).map((d) => new Date(d!).getTime()));
        const data = warrantyMode ? [...r.data].sort((a, b) => (coverView === 'expired' ? firstEnd(b) - firstEnd(a) : firstEnd(a) - firstEnd(b))) : r.data;
        setRows(data);
      }
    });
  }, [token, fixedCategory, warrantyMode, coverView, softwareView]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!token) return;
    assetsApi.ownerTeams(token).then((r) => { if (r.success && r.data) setTeams(r.data); });
  }, [token]);

  const save = async () => {
    if (!token || !editing) return;
    // Who has it and its status change through Check out, Check in and Retire, not this form (AUT-205).
    const { assignedUserId: _a, status, history: _h, canDelete: _c, accountId: _ac, vendorAccountId: _v, purchaseOrderId: _p, ...rest } = editing;
    const payload: Record<string, unknown> = { ...rest };
    if (editing.installedSoftware) payload.installedSoftware = editing.installedSoftware.map(({ support: _s, ...sw }) => sw);
    if (!editing._id) payload.status = status;
    else if (status && status !== rows.find((r) => r._id === editing._id)?.status) payload.status = status;
    if (fixedCategory && !payload.category) payload.category = fixedCategory;
    if (payload.ownerTeamId && typeof payload.ownerTeamId === 'object') payload.ownerTeamId = (payload.ownerTeamId as { _id: string })._id;
    const res = editing._id ? await assetsApi.update(editing._id, payload, token) : await assetsApi.create(payload, token);
    if (res.success) { setEditing(null); load(); } else alert(res.message);
  };
  const remove = async (id: string) => {
    if (!token || !confirm('Delete this asset? Only an asset added by mistake can be deleted.')) return;
    const r = await assetsApi.remove(id, token);
    if (!r.success) alert(r.message);
    load();
  };
  const restore = async (id: string) => {
    if (!token) return;
    const r = await assetsApi.restore(id, token);
    if (!r.success) alert(r.message);
    load();
  };

  return (
    <SectionPage title={title} subtitle={subtitle} toolbar={<div className="flex gap-2"><ExportButton rows={rows} filename="assets" columns={[
      { header: 'Tag', value: (r) => r.assetTag },
      { header: 'Name', value: (r) => r.name },
      { header: 'Category', value: (r) => choiceLabel(allAssetCategories(), r.category) },
      { header: 'Status', value: (r) => r.status },
      { header: 'Assigned to', value: (r) => nameOf(r.assignedUserId, '') },
      { header: 'Serial', value: (r) => r.serialNumber ?? '' },
      { header: 'Value', value: (r) => r.purchaseCost ?? 0 },
      { header: 'Warranty expiry', value: (r) => (r.warrantyExpiry ? new Date(r.warrantyExpiry).toLocaleDateString() : '') },
    ]} />{warrantyMode && (
      <Select value={coverView} onChange={(e) => setCoverView(e.target.value as 'expiring' | 'expired')}>
        <option value="expiring">Ending in the next year</option>
        <option value="expired">Already ended</option>
      </Select>
    )}{!warrantyMode && (
      <Select aria-label="Software support" value={softwareView} onChange={(e) => setSoftwareView(e.target.value as '' | 'ended' | 'ending')}>
        <option value="">All software</option>
        <option value="ended">Software support ended</option>
        <option value="ending">Software support ends soon</option>
      </Select>
    )}{!warrantyMode && !fixedCategory && <TagFormatButton />}<PrimaryButton onClick={() => setEditing({ category: fixedCategory ?? 'laptop', status: 'in_stock', currency: baseCurrency() })}>+ Add asset</PrimaryButton></div>}>
      {loading ? <ModuleLoader size="block" label="Loading assets…" /> : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">{softwareView ? 'No assets match.' : 'No assets yet.'}</p>
      ) : (
        tableWrap(
          <>
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Asset</th>
                <th className="text-left px-4 py-2.5 font-medium">{warrantyMode ? 'Warranty' : 'Category'}</th>
                <th className="text-left px-4 py-2.5 font-medium">Assigned to</th>
                <th className="text-left px-4 py-2.5 font-medium">Status</th>
                <th className="text-right px-4 py-2.5 font-medium">{warrantyMode ? 'AMC' : 'Value'}</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a._id} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)]">
                  <td className="px-4 py-2.5"><p className="font-medium">{a.name}</p><p className="text-[11px] text-[color:var(--text-muted)]">{a.assetTag}{a.hostname ? ` · ${a.hostname}` : ''}</p><SoftwareSummary asset={a} /></td>
                  <td className="px-4 py-2.5">{warrantyMode ? (a.warrantyExpiry ? new Date(a.warrantyExpiry).toLocaleDateString() : '—') : <span>{choiceLabel(allAssetCategories(), a.category)}</span>}{warrantyMode && typeof a.ownerTeamId === 'object' && a.ownerTeamId ? <p className="text-[11px] text-[color:var(--text-muted)]">{a.ownerTeamId.name}</p> : null}</td>
                  <td className="px-4 py-2.5">{nameOf(a.assignedUserId, '—')}</td>
                  <td className="px-4 py-2.5"><StatusPill label={a.status} tone={assetStatusTone[a.status]} /></td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{warrantyMode ? (a.amcExpiry ? new Date(a.amcExpiry).toLocaleDateString() : '—') : money(a.purchaseCost, a.currency)}</td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    {(a.status === 'in_stock' || a.status === 'assigned') && (
                      <button onClick={() => setMoving({ asset: a, kind: 'check_out' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">{a.assignedUserId ? 'Transfer' : 'Check out'}</button>
                    )}
                    {a.assignedUserId && <button onClick={() => setMoving({ asset: a, kind: 'check_in' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Check in</button>}
                    {!a.assignedUserId && (a.status === 'in_stock' || a.status === 'in_repair') && <button onClick={() => setMoving({ asset: a, kind: 'retire' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Retire</button>}
                    {a.status === 'retired' && <button onClick={() => restore(a._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Restore</button>}
                    {a.status === 'retired' && <button onClick={() => setMoving({ asset: a, kind: 'dispose' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Dispose</button>}
                    <button onClick={() => setHistoryId(a._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">History</button>
                    <Link to={`/service/tickets?affectedAssetId=${a._id}`} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Tickets</Link>
                    <button onClick={() => setLinksId(a._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Links</button>
                    {a.status !== 'disposed' && <button onClick={() => setEditing(a)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Edit</button>}
                    {a.canDelete && <button onClick={() => remove(a._id)} className="text-rose-500 hover:underline text-xs">Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </>
        )
      )}

      {editing && (
        <Modal title={editing._id ? 'Edit asset' : 'Add asset'} onClose={() => setEditing(null)} wide footer={<><GhostButton onClick={() => setEditing(null)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name"><TextInput value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></Field>
            <Field label="Category">
              <Select value={editing.category ?? 'laptop'} onChange={(e) => setEditing({ ...editing, category: e.target.value })}>
                {assetCategories(editing.category).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </Select>
            </Field>
            {editing._id ? (
              (() => {
                const current = rows.find((r) => r._id === editing._id)?.status ?? editing.status;
                const choices = current === 'in_repair' ? ['in_repair', editing.assignedUserId ? 'assigned' : 'in_stock'] : current === 'in_stock' || current === 'assigned' ? [current, 'in_repair'] : [current ?? 'in_stock'];
                return (
                  <Field label="Status">
                    <Select value={editing.status ?? current} onChange={(e) => setEditing({ ...editing, status: e.target.value })} disabled={choices.length < 2}>
                      {choices.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
                    </Select>
                  </Field>
                );
              })()
            ) : (
              <Field label="Status">
                <Select value={editing.status ?? 'in_stock'} onChange={(e) => setEditing({ ...editing, status: e.target.value })}>
                  {['in_stock', 'in_repair'].map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
                </Select>
              </Field>
            )}
            <Field label="Serial number"><TextInput value={editing.serialNumber ?? ''} onChange={(e) => setEditing({ ...editing, serialNumber: e.target.value })} /></Field>
            <Field label="Manufacturer"><TextInput value={editing.manufacturer ?? ''} onChange={(e) => setEditing({ ...editing, manufacturer: e.target.value })} /></Field>
            <Field label="Model"><TextInput value={editing.deviceModel ?? ''} onChange={(e) => setEditing({ ...editing, deviceModel: e.target.value })} /></Field>
            <Field label="Purchase cost"><TextInput type="number" value={editing.purchaseCost ?? 0} onChange={(e) => setEditing({ ...editing, purchaseCost: Number(e.target.value) })} /></Field>
            <Field label="Currency"><TextInput value={editing.currency ?? baseCurrency()} maxLength={3} onChange={(e) => setEditing({ ...editing, currency: e.target.value.toUpperCase() })} /></Field>
            <Field label="Owner team">
              <Select value={(typeof editing.ownerTeamId === 'object' ? editing.ownerTeamId?._id : editing.ownerTeamId) ?? ''} onChange={(e) => setEditing({ ...editing, ownerTeamId: e.target.value || null })}>
                <option value="">None (reminders go to the assignee and admins)</option>
                {teams.map((t) => <option key={t._id} value={t._id}>{t.name}</option>)}
              </Select>
            </Field>
            <Field label="Location"><TextInput value={editing.location ?? ''} onChange={(e) => setEditing({ ...editing, location: e.target.value })} /></Field>
            <Field label="Warranty expiry"><TextInput type="date" value={(editing.warrantyExpiry ?? '').slice(0, 10)} onChange={(e) => setEditing({ ...editing, warrantyExpiry: e.target.value })} /></Field>
            <Field label="AMC expiry"><TextInput type="date" value={(editing.amcExpiry ?? '').slice(0, 10)} onChange={(e) => setEditing({ ...editing, amcExpiry: e.target.value })} /></Field>
            {hasNetworkDetails(editing.category) && (
              <>
                <Field label="Hostname"><TextInput value={editing.hostname ?? ''} onChange={(e) => setEditing({ ...editing, hostname: e.target.value })} /></Field>
                <Field label="IP address"><TextInput value={editing.ipAddress ?? ''} onChange={(e) => setEditing({ ...editing, ipAddress: e.target.value })} /></Field>
                <Field label="Environment"><TextInput value={editing.environment ?? ''} onChange={(e) => setEditing({ ...editing, environment: e.target.value })} /></Field>
              </>
            )}
          </div>
          <div className="mt-4">
            <InstalledSoftwareEditor value={editing.installedSoftware ?? []} onChange={(installedSoftware) => setEditing({ ...editing, installedSoftware })} />
          </div>
        </Modal>
      )}
      {moving && <MoveModal asset={moving.asset} kind={moving.kind} people={people} onClose={() => setMoving(null)} onDone={() => { setMoving(null); load(); }} />}
      {historyId && <HistoryModal id={historyId} onClose={() => setHistoryId(null)} />}
      {linksId && (
        <RecordLinksDrawer type="asset" id={linksId} title={rows.find((r) => r._id === linksId)?.name} onClose={() => setLinksId(null)} />
      )}
    </SectionPage>
  );
}

export function AssetsInventory() {
  return <AssetList title="Inventory" subtitle="All assignable hardware and equipment. Assets can be tied to a customer account or vendor." />;
}
export function AssetsServers() {
  return <AssetList title="Servers" subtitle="Servers and infrastructure configuration items." fixedCategory="server" />;
}
export function AssetsWarranty() {
  return <AssetList title="Warranty & AMC" subtitle="Assets with warranty or AMC coverage, sorted by expiry." warrantyMode />;
}

export function AssetsLicenses() {
  const { token } = useAuth();
  const [rows, setRows] = useState<AssetLicense[]>([]);
  // Installed copies from discovery against seats (AUT-210).
  const [installed, setInstalled] = useState<Record<string, { installed: number; over: number }>>({});
  const [editing, setEditing] = useState<Partial<AssetLicense> | null>(null);
  const [seatsFor, setSeatsFor] = useState<string | null>(null);
  const [newHolder, setNewHolder] = useState('');
  const [loading, setLoading] = useState(true);
  const people = usePeople(token);

  const load = useCallback(() => {
    if (!token) return;
    assetsApi.listLicenses(token).then((r) => { setLoading(false); if (r.success && r.data) setRows(r.data); });
    discoveryApi.compliance(token).then((r) => { if (r.success && r.data) setInstalled(Object.fromEntries(r.data.map((x) => [x._id, { installed: x.installed, over: x.over }]))); });
  }, [token]);
  useEffect(load, [load]);

  const save = async () => {
    if (!token || !editing) return;
    // Used seats are counted from the people holding one (AUT-204).
    const { seatsUsed: _u, seatsFree: _f, overAllocated: _o, assignedUserIds: _a, vendorAccountId: _v, ...payload } = editing;
    const res = editing._id ? await assetsApi.updateLicense(editing._id, payload, token) : await assetsApi.createLicense(payload, token);
    if (res.success) { setEditing(null); load(); } else alert(res.message);
  };
  const remove = async (id: string) => {
    if (!token || !confirm('Delete license?')) return;
    const r = await assetsApi.removeLicense(id, token);
    if (!r.success) alert(r.message);
    load();
  };
  const seatLicense = rows.find((r) => r._id === seatsFor) ?? null;
  const assign = async () => {
    if (!token || !seatsFor || !newHolder) return;
    const r = await assetsApi.assignSeat(seatsFor, newHolder, token);
    if (r.success) { setNewHolder(''); load(); } else alert(r.message);
  };
  const release = async (userId: string) => {
    if (!token || !seatsFor) return;
    const r = await assetsApi.releaseSeat(seatsFor, userId, token);
    if (r.success) load(); else alert(r.message);
  };

  return (
    <SectionPage title="Licenses" subtitle="Software licenses and seat allocation." toolbar={<PrimaryButton onClick={() => setEditing({ status: 'active', currency: baseCurrency(), seatsTotal: 1, billingPeriod: 'yearly' })}>+ Add license</PrimaryButton>}>
      {loading ? <ModuleLoader size="block" label="Loading licenses…" /> : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No licenses tracked yet.</p>
      ) : (
        tableWrap(
          <>
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr><th className="text-left px-4 py-2.5 font-medium">License</th><th className="text-left px-4 py-2.5 font-medium">Seats</th><th className="text-left px-4 py-2.5 font-medium">Renewal</th><th className="text-left px-4 py-2.5 font-medium">Status</th><th className="text-right px-4 py-2.5 font-medium">Per year</th><th className="px-4 py-2.5" /></tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l._id} className="border-t border-[color:var(--border-subtle)]">
                  <td className="px-4 py-2.5"><p className="font-medium">{l.name}</p><p className="text-[11px] text-[color:var(--text-muted)]">{l.vendor || '—'}</p></td>
                  <td className="px-4 py-2.5 tabular-nums">{l.seatsUsed}/{l.seatsTotal}{l.overAllocated && <span className="ml-2"><StatusPill label="over-allocated" tone="red" /></span>}{installed[l._id] && <p className={`text-[11px] ${installed[l._id].over ? 'text-rose-500' : 'text-[color:var(--text-muted)]'}`}>{installed[l._id].installed} installed{installed[l._id].over ? `, ${installed[l._id].over} over` : ''}</p>}</td>
                  <td className="px-4 py-2.5 text-[color:var(--text-muted)]">{l.renewalDate ? new Date(l.renewalDate).toLocaleDateString() : '—'}</td>
                  <td className="px-4 py-2.5"><StatusPill label={l.status} tone={assetStatusTone[l.status]} /></td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{money((l.seatCost ?? 0) * l.seatsTotal * (l.billingPeriod === 'monthly' ? 12 : 1), l.currency)}<p className="text-[11px] text-[color:var(--text-muted)]">{l.billingPeriod === 'monthly' ? 'billed monthly' : 'billed yearly'}</p></td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    <button onClick={() => setSeatsFor(l._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Seats</button>
                    <button onClick={() => setEditing(l)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Edit</button>
                    {(l.assignedUserIds ?? []).length === 0 && <button onClick={() => remove(l._id)} className="text-rose-500 hover:underline text-xs">Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </>
        )
      )}

      {editing && (
        <Modal title={editing._id ? 'Edit license' : 'Add license'} onClose={() => setEditing(null)} footer={<><GhostButton onClick={() => setEditing(null)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <Field label="Name"><TextInput value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></Field>
          <Field label="Vendor"><TextInput value={editing.vendor ?? ''} onChange={(e) => setEditing({ ...editing, vendor: e.target.value })} /></Field>
          <Field label="Installed software name contains (to count installed copies from discovery)"><TextInput value={editing.softwareMatch ?? ''} placeholder="e.g. Figma" onChange={(e) => setEditing({ ...editing, softwareMatch: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Seats total"><TextInput type="number" value={editing.seatsTotal ?? 1} onChange={(e) => setEditing({ ...editing, seatsTotal: Number(e.target.value) })} /></Field>
            <Field label={editing.billingPeriod === 'monthly' ? 'Seat cost / month' : 'Seat cost / year'}><TextInput type="number" value={editing.seatCost ?? 0} onChange={(e) => setEditing({ ...editing, seatCost: Number(e.target.value) })} /></Field>
            <Field label="Billed">
              <Select value={editing.billingPeriod ?? 'yearly'} onChange={(e) => setEditing({ ...editing, billingPeriod: e.target.value as 'monthly' | 'yearly' })}>
                <option value="yearly">Yearly</option>
                <option value="monthly">Monthly</option>
              </Select>
            </Field>
            <Field label="Currency"><TextInput value={editing.currency ?? baseCurrency()} maxLength={3} onChange={(e) => setEditing({ ...editing, currency: e.target.value.toUpperCase() })} /></Field>
            <Field label="Renewal date"><TextInput type="date" value={(editing.renewalDate ?? '').slice(0, 10)} onChange={(e) => setEditing({ ...editing, renewalDate: e.target.value })} /></Field>
          </div>
          <Field label="Status">
            <Select value={editing.status ?? 'active'} onChange={(e) => setEditing({ ...editing, status: e.target.value })}>
              {['active', 'expired', 'cancelled'].map((s) => <option key={s} value={s}>{s}</option>)}
            </Select>
          </Field>
        </Modal>
      )}

      {seatLicense && (
        <Modal title={`Seats · ${seatLicense.name}`} onClose={() => setSeatsFor(null)} footer={<GhostButton onClick={() => setSeatsFor(null)}>Close</GhostButton>}>
          <p className="text-sm text-[color:var(--text-muted)] mb-3">{seatLicense.seatsUsed} of {seatLicense.seatsTotal} seats used.</p>
          {(seatLicense.assignedUserIds ?? []).length === 0 ? <p className="text-sm mb-3">Nobody has a seat yet.</p> : (
            <ul className="mb-4 divide-y divide-[color:var(--border-subtle)]">
              {(seatLicense.assignedUserIds ?? []).map((u) => (
                <li key={u._id} className="flex items-center justify-between py-2 text-sm">
                  <span>{u.name}{u.email ? <span className="text-[11px] text-[color:var(--text-muted)] ml-2">{u.email}</span> : null}</span>
                  <button onClick={() => release(u._id)} className="text-rose-500 hover:underline text-xs">Release</button>
                </li>
              ))}
            </ul>
          )}
          {seatLicense.status === 'active' && seatLicense.seatsUsed < seatLicense.seatsTotal ? (
            <div className="flex gap-2 items-end">
              <div className="flex-1"><Field label="Give a seat to"><PersonSelect value={newHolder} onChange={setNewHolder} people={toPeople(people.filter((p) => !(seatLicense.assignedUserIds ?? []).some((u) => u._id === p._id)))} /></Field></div>
              <PrimaryButton onClick={assign} disabled={!newHolder}>Assign</PrimaryButton>
            </div>
          ) : (
            <p className="text-[12px] text-[color:var(--text-muted)]">{seatLicense.status !== 'active' ? `This licence is ${seatLicense.status}.` : 'All seats are taken. Release one or add seats to give another.'}</p>
          )}
        </Modal>
      )}
    </SectionPage>
  );
}
