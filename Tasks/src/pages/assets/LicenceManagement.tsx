import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import {
  assetsApi,
  coreApi,
  licenceApi,
  procurementApi,
  type AssetLicense,
  type LicenceCompliance,
  type LicenceRule,
  type LicenceSeats,
  type ReclaimRow,
  type RenewalDecision,
  type WorkspacePerson,
} from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { formatNumber } from '../../lib/regional';

/** Software licence lifecycle (AUT-213): seats and rules, reclaim, renewal decisions and compliance. */

type Tab = 'seats' | 'reclaim' | 'renewals' | 'compliance' | 'settings';
const day = (v?: string | null) => (v ? formatDateDDMMYYYY(v) : '—');
const money = (n: number, c: string) => `${formatNumber(n, { maximumFractionDigits: 2 })} ${c}`;
const named = (v: unknown) => (v && typeof v === 'object' && 'name' in (v as object) ? (v as { name: string }).name : '');
const list = (v: string) => v.split(',').map((x) => x.trim()).filter(Boolean);

function useLicences() {
  const { token } = useAuth();
  const [rows, setRows] = useState<AssetLicense[]>([]);
  const load = useCallback(() => {
    if (token) void assetsApi.listLicenses(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  return { rows, load };
}

function usePeople() {
  const { token } = useAuth();
  const [people, setPeople] = useState<WorkspacePerson[]>([]);
  useEffect(() => {
    if (token) void coreApi.people(token).then((r) => r.success && r.data && setPeople(r.data));
  }, [token]);
  return people;
}

function RuleForm({ licences, initial, onClose, onSaved }: { licences: AssetLicense[]; initial: Partial<LicenceRule>; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const [teams, setTeams] = useState<Array<{ _id: string; name: string }>>([]);
  const [d, setD] = useState({
    _id: initial._id,
    licenseId: typeof initial.licenseId === 'object' ? initial.licenseId._id : initial.licenseId ?? '',
    name: initial.name ?? '',
    teamIds: (initial.teamIds ?? []).map((t) => (typeof t === 'object' ? t._id : t)),
    departments: (initial.departments ?? []).join(', '),
    designations: (initial.designations ?? []).join(', '),
    levels: (initial.levels ?? []).join(', '),
    action: initial.action ?? 'assign',
  });
  const [error, setError] = useState('');
  useEffect(() => {
    if (token) void assetsApi.ownerTeams(token).then((r) => r.success && setTeams(r.data ?? []));
  }, [token]);
  const save = async () => {
    if (!token) return;
    const r = await licenceApi.saveRule({ _id: d._id, licenseId: d.licenseId, name: d.name, teamIds: d.teamIds, departments: list(d.departments), designations: list(d.designations), levels: list(d.levels), action: d.action as 'assign' | 'task' }, token);
    if (r.success) onSaved();
    else setError(r.message ?? 'Could not save');
  };
  return (
    <Modal title={d._id ? 'Edit entitlement rule' : 'New entitlement rule'} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={() => void save()}>Save</PrimaryButton></>}>
      <Field label="Licence"><Select value={d.licenseId} onChange={(e) => setD({ ...d, licenseId: e.target.value })}><option value="">Choose</option>{licences.map((l) => <option key={l._id} value={l._id}>{l.name}</option>)}</Select></Field>
      <Field label="Name"><TextInput value={d.name} placeholder="Developers get the IDE" onChange={(e) => setD({ ...d, name: e.target.value })} /></Field>
      <Field label="Teams">
        <div className="flex flex-wrap gap-3 text-sm">
          {teams.map((t) => (
            <label key={t._id} className="flex items-center gap-1"><input type="checkbox" checked={d.teamIds.includes(t._id)} onChange={(e) => setD({ ...d, teamIds: e.target.checked ? [...d.teamIds, t._id] : d.teamIds.filter((x) => x !== t._id) })} />{t.name}</label>
          ))}
        </div>
      </Field>
      <Field label="Departments (comma separated)"><TextInput value={d.departments} onChange={(e) => setD({ ...d, departments: e.target.value })} /></Field>
      <Field label="Designations (comma separated)"><TextInput value={d.designations} onChange={(e) => setD({ ...d, designations: e.target.value })} /></Field>
      <Field label="Levels (comma separated)"><TextInput value={d.levels} onChange={(e) => setD({ ...d, levels: e.target.value })} /></Field>
      <Field label="Then">
        <Select value={d.action} onChange={(e) => setD({ ...d, action: e.target.value as 'assign' | 'task' })}>
          <option value="assign">Give the seat at once</option>
          <option value="task">Ask IT to give it</option>
        </Select>
      </Field>
      <p className="text-xs text-[color:var(--text-muted)]">People must match every filled-in condition. Seats are given when a new joiner's account is linked and when a job change applies; seats a rule gave go back when no rule gives them any more, and every seat goes back when access closes at exit.</p>
      {error && <p className="text-sm text-red-400">{error}</p>}
    </Modal>
  );
}

function SeatsTab() {
  const { token } = useAuth();
  const { rows: licences, load: loadLicences } = useLicences();
  const people = usePeople();
  const [rules, setRules] = useState<LicenceRule[]>([]);
  const [open, setOpen] = useState<LicenceSeats | null>(null);
  const [editing, setEditing] = useState<Partial<LicenceRule> | null>(null);
  const [give, setGive] = useState('');
  const [msg, setMsg] = useState('');
  const loadRules = useCallback(() => {
    if (token) void licenceApi.rules(token).then((r) => r.success && setRules(r.data ?? []));
  }, [token]);
  useEffect(loadRules, [loadRules]);
  const openSeats = (id: string) => token && void licenceApi.seats(id, token).then((r) => r.success && r.data && setOpen(r.data));
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('licence');
    if (id) openSeats(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  const act = async (fn: () => Promise<{ success: boolean; data?: LicenceSeats; message?: string }>) => {
    const r = await fn();
    if (r.success && r.data) setOpen(r.data);
    setMsg(r.success ? '' : r.message ?? 'Could not do that');
    loadLicences();
  };
  const current = open ? licences.find((l) => l._id === open.licence._id) : null;
  return (
    <div className="space-y-4">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Licence</th><th>Seats held</th><th>Renews</th><th>Owner</th><th /></tr></thead>
        <tbody>
          {licences.map((l) => (
            <tr key={l._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{l.name} {l.status !== 'active' && <StatusPill label={l.status} tone="slate" />} {l.cancelAt && <span className="text-xs text-amber-500">ends {day(l.cancelAt)}</span>}</td>
              <td>{l.assignedUserIds?.length ?? l.seatsUsed} of {l.seatsTotal}</td>
              <td>{day(l.renewalDate)}</td>
              <td>{people.find((p) => p._id === l.ownerUserId)?.name ?? '—'}</td>
              <td className="text-right"><GhostButton onClick={() => openSeats(l._id)}>Seats</GhostButton></td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Entitlement rules</h2>
        <div className="flex gap-2">
          <GhostButton onClick={() => token && void licenceApi.applyRules(token).then((r) => setMsg(r.success && r.data ? `${r.data.given} seats given, ${r.data.asked} asked of IT, ${r.data.taken} taken back` : r.message ?? 'Could not apply'))}>Apply to everyone now</GhostButton>
          <PrimaryButton onClick={() => setEditing({})}>New rule</PrimaryButton>
        </div>
      </div>
      {msg && <p className="text-xs">{msg}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Rule</th><th>Licence</th><th>Who</th><th>Then</th><th /></tr></thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{r.name}</td>
              <td>{named(r.licenseId)}</td>
              <td className="text-xs">{[r.teamIds.map(named).filter(Boolean).join(', '), r.departments.join(', '), r.designations.join(', '), r.levels.join(', ')].filter(Boolean).join(' · ')}</td>
              <td>{r.action === 'assign' ? 'Give at once' : 'Ask IT'}</td>
              <td className="text-right whitespace-nowrap">
                <GhostButton onClick={() => setEditing(r)}>Edit</GhostButton>
                <GhostButton onClick={() => token && window.confirm('Delete this rule? Seats it gave stay until a job change.') && void licenceApi.deleteRule(r._id, token).then(loadRules)}>Delete</GhostButton>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing && <RuleForm licences={licences} initial={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); loadRules(); }} />}
      {open && token && (
        <Modal wide title={`Seats on ${open.licence.name}`} onClose={() => setOpen(null)}>
          <p className="text-xs text-[color:var(--text-muted)]">{open.seats.length} of {open.licence.seatsTotal} seats held. Seats unused for {open.licence.reclaimAfterDays} days are suggested for reclaim.</p>
          <div className="flex gap-2">
            <Select value={give} onChange={(e) => setGive(e.target.value)}><option value="">Give a seat to…</option>{people.filter((p) => !open.seats.some((s) => s.userId === p._id)).map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}</Select>
            <PrimaryButton disabled={!give} onClick={() => void act(() => licenceApi.giveSeat(open.licence._id, give, token)).then(() => setGive(''))}>Give</PrimaryButton>
          </div>
          {msg && <p className="text-xs text-red-400">{msg}</p>}
          <table className="w-full text-xs">
            <thead className="text-left text-[color:var(--text-muted)]"><tr><th className="py-1">Person</th><th>Given</th><th>By</th><th>Last used</th><th>Installed</th><th /></tr></thead>
            <tbody>
              {open.seats.map((s) => (
                <tr key={s.userId} className="border-t border-[color:var(--border-subtle)]">
                  <td className="py-1">{s.name}</td>
                  <td>{day(s.assignedAt)}</td>
                  <td>{s.source === 'rule' ? 'Rule' : 'Hand'}</td>
                  <td>{s.lastUsedAt ? `${day(s.lastUsedAt)}${s.usageSource ? ` (${s.usageSource})` : ''}` : 'Not reported'}</td>
                  <td>{s.installed === null ? '—' : s.installed ? 'Yes' : 'No'}</td>
                  <td className="text-right"><GhostButton onClick={() => window.confirm(`Take ${s.name}'s seat back now?`) && void act(() => licenceApi.takeSeat(open.licence._id, s.userId, token))}>Take back</GhostButton></td>
                </tr>
              ))}
            </tbody>
          </table>
          {current && (
            <div className="grid grid-cols-3 gap-2 border-t border-[color:var(--border-subtle)] pt-3">
              <Field label="Owner (decides renewals)">
                <Select value={current.ownerUserId ?? ''} onChange={(e) => void licenceApi.policy(current._id, { ownerUserId: e.target.value || null }, token).then(loadLicences)}>
                  <option value="">Licence managers</option>
                  {people.map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}
                </Select>
              </Field>
              <Field label="Reclaim after (days unused)"><TextInput type="number" min={1} defaultValue={current.reclaimAfterDays ?? 60} onBlur={(e) => void licenceApi.policy(current._id, { reclaimAfterDays: Number(e.target.value) }, token).then(loadLicences)} /></Field>
              <Field label="Ask to decide (days before renewal)"><TextInput type="number" min={1} defaultValue={current.decisionLeadDays ?? 30} onBlur={(e) => void licenceApi.policy(current._id, { decisionLeadDays: Number(e.target.value) }, token).then(loadLicences)} /></Field>
            </div>
          )}
          <p className="text-xs text-[color:var(--text-muted)]">Last use comes from a vendor's API or a script: POST to /api/assets/licence-management/licences/{open.licence._id}/usage with a list of email and lastUsedAt.</p>
        </Modal>
      )}
    </div>
  );
}

function ReclaimTab() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ReclaimRow[]>([]);
  const [msg, setMsg] = useState('');
  const [now, setNow] = useState(0);
  const load = useCallback(() => {
    if (token) void licenceApi.reclaim(token).then((r) => {
      setNow(Date.now());
      if (r.success) setRows(r.data ?? []);
    });
  }, [token]);
  useEffect(load, [load]);
  const act = async (fn: () => Promise<{ success: boolean; message?: string }>, ok: string) => {
    const r = await fn();
    setMsg(r.success ? ok : r.message ?? 'Could not do that');
    load();
  };
  return (
    <div className="space-y-2">
      <p className="text-xs text-[color:var(--text-muted)]">Seats not used for each licence's reclaim period. The holder is warned and has a week to keep the seat by using it.</p>
      {msg && <p className="text-xs">{msg}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Licence</th><th>Person</th><th>Why</th><th>Saves a year</th><th>Warned</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.licenseId + r.userId} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{r.licence}</td>
              <td>{r.name}</td>
              <td className="text-xs">{r.reason}</td>
              <td>{money(r.yearlySaving, r.currency)}</td>
              <td>{day(r.warnedAt)}</td>
              <td className="text-right whitespace-nowrap">
                {!r.warnedAt && token && <GhostButton onClick={() => void act(() => licenceApi.warn(r.licenseId, r.userId, token), `${r.name} was warned`)}>Warn</GhostButton>}
                {r.canReclaimFrom && new Date(r.canReclaimFrom).getTime() <= now && token && <PrimaryButton onClick={() => void act(() => licenceApi.take(r.licenseId, r.userId, token), 'Seat taken back')}>Reclaim</PrimaryButton>}
                {r.canReclaimFrom && new Date(r.canReclaimFrom).getTime() > now && <span className="text-xs text-[color:var(--text-muted)]">from {day(r.canReclaimFrom)}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No unused seats to reclaim.</p>}
    </div>
  );
}

function RenewalsTab() {
  const { token } = useAuth();
  const { rows: licences } = useLicences();
  const [rows, setRows] = useState<RenewalDecision[]>([]);
  const [vendors, setVendors] = useState<Array<{ _id: string; name: string }>>([]);
  const [open, setOpen] = useState<RenewalDecision | null>(null);
  const [d, setD] = useState<{ choice: string; newSeats: string; note: string; raisePo: boolean; vendorAccountId: string }>({ choice: 'renew', newSeats: '', note: '', raisePo: false, vendorAccountId: '' });
  const [error, setError] = useState('');
  const [startFor, setStartFor] = useState('');
  const [askedFor, setAskedFor] = useState(() => new URLSearchParams(window.location.search).get('decision'));
  const load = useCallback(() => {
    if (token) void licenceApi.decisions(token).then((r) => r.success && setRows(r.data ?? []));
  }, [token]);
  useEffect(load, [load]);
  const asked = askedFor ? rows.find((r) => r._id === askedFor) : undefined;
  if (asked) {
    setAskedFor(null);
    setOpen(asked);
  }
  useEffect(() => {
    if (token) void procurementApi.listVendors(token).then((r) => r.success && r.data && setVendors(r.data.map((v) => ({ _id: v._id, name: v.name }))));
  }, [token]);
  const lic = (r: RenewalDecision) => (typeof r.licenseId === 'object' ? r.licenseId : null);
  const save = async () => {
    if (!token || !open) return;
    const r = await licenceApi.decide(open._id, { choice: d.choice, newSeats: d.choice === 'reduce' ? Number(d.newSeats) : undefined, note: d.note, raisePo: d.raisePo, vendorAccountId: d.vendorAccountId || undefined }, token);
    if (r.success) {
      setOpen(null);
      load();
    } else setError(r.message ?? 'Could not save');
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Decide a renewal now">
          <Select value={startFor} onChange={(e) => setStartFor(e.target.value)}><option value="">Choose a licence</option>{licences.filter((l) => l.renewalDate && l.status === 'active').map((l) => <option key={l._id} value={l._id}>{l.name} ({day(l.renewalDate)})</option>)}</Select>
        </Field>
        <GhostButton disabled={!startFor} onClick={() => token && void licenceApi.openDecision(startFor, token).then((r) => (r.success ? load() : setError(r.message ?? 'Could not open')))}>Open decision</GhostButton>
      </div>
      {error && !open && <p className="text-sm text-red-400">{error}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Licence</th><th>Renews</th><th>Used</th><th>Suggested</th><th>Decision</th><th>Status</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{lic(r)?.name}</td>
              <td>{day(r.renewalDate)}</td>
              <td>{r.snapshot.utilisationPercent}% of {r.snapshot.seatsTotal}</td>
              <td className="text-xs">{r.snapshot.suggestedSaving > 0 ? `Reduce to ${r.snapshot.suggestedSeats}, saves ${money(r.snapshot.suggestedSaving, r.snapshot.currency)} a year` : 'Renew'}</td>
              <td className="text-xs">{r.choice ? `${r.choice === 'reduce' ? `Reduce to ${r.newSeats}` : r.choice}${r.annualChange ? ` (${money(r.annualChange, r.snapshot.currency)} a year)` : ''}` : '—'}{r.rejectionNote ? ` · rejected: ${r.rejectionNote}` : ''}</td>
              <td><StatusPill label={r.status} tone={r.status === 'decided' ? 'green' : r.status === 'rejected' ? 'red' : 'amber'} /></td>
              <td className="text-right whitespace-nowrap">
                {(r.status === 'open' || r.status === 'rejected') && <PrimaryButton onClick={() => { setOpen(r); setError(''); setD({ choice: 'renew', newSeats: String(r.snapshot.suggestedSeats), note: '', raisePo: false, vendorAccountId: lic(r)?.vendorAccountId ?? '' }); }}>Decide</PrimaryButton>}
                {r.status === 'pending_approval' && token && <GhostButton onClick={() => void licenceApi.reopen(r._id, token).then(load)}>Take back</GhostButton>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">Owners are asked to decide each licence's renewal before it renews.</p>}
      {open && (
        <Modal title={`Renewal of ${lic(open)?.name} on ${day(open.renewalDate)}`} onClose={() => setOpen(null)} footer={<><GhostButton onClick={() => setOpen(null)}>Cancel</GhostButton><PrimaryButton onClick={() => void save()}>Decide</PrimaryButton></>}>
          <p className="text-sm">
            {open.snapshot.assigned} of {open.snapshot.seatsTotal} seats held{open.snapshot.installed !== null ? `, ${open.snapshot.installed} installed` : ''} ({open.snapshot.utilisationPercent}% used). It costs {money(open.snapshot.annualCost, open.snapshot.currency)} a year.
            {open.snapshot.suggestedSaving > 0 ? ` Reducing to ${open.snapshot.suggestedSeats} seats saves ${money(open.snapshot.suggestedSaving, open.snapshot.currency)} a year.` : ''}
          </p>
          <Field label="Decision">
            <Select value={d.choice} onChange={(e) => setD({ ...d, choice: e.target.value })}>
              <option value="renew">Renew as it is</option>
              <option value="reduce">Reduce seats</option>
              <option value="cancel">Cancel at renewal</option>
            </Select>
          </Field>
          {d.choice === 'reduce' && <Field label="Seats to keep"><TextInput type="number" min={1} value={d.newSeats} onChange={(e) => setD({ ...d, newSeats: e.target.value })} /></Field>}
          <Field label="Note"><TextArea rows={2} value={d.note} onChange={(e) => setD({ ...d, note: e.target.value })} /></Field>
          {d.choice !== 'cancel' && (
            <>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={d.raisePo} onChange={(e) => setD({ ...d, raisePo: e.target.checked })} /> Make a draft purchase order for the next term</label>
              {d.raisePo && <Field label="Vendor"><Select value={d.vendorAccountId} onChange={(e) => setD({ ...d, vendorAccountId: e.target.value })}><option value="">Choose</option>{vendors.map((v) => <option key={v._id} value={v._id}>{v.name}</option>)}</Select></Field>}
            </>
          )}
          <p className="text-xs text-[color:var(--text-muted)]">Changes above the approval threshold in Settings go to Approvals first; the purchase order is made once the change is approved only when it applies at once.</p>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </Modal>
      )}
    </div>
  );
}

function ComplianceTab() {
  const { token } = useAuth();
  const [data, setData] = useState<LicenceCompliance | null>(null);
  useEffect(() => {
    if (token) void licenceApi.compliance(token).then((r) => r.success && setData(r.data ?? null));
  }, [token]);
  if (!data) return null;
  return (
    <div className="space-y-4">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1">Product</th><th>Bought</th><th>Held</th><th>Installed</th><th>Status</th><th>Unused a year</th><th>Cost a year</th></tr></thead>
        <tbody>
          {data.products.map((p) => (
            <tr key={p._id} className="border-t border-[color:var(--border-subtle)]">
              <td className="py-1.5">{p.name}</td>
              <td>{p.bought}</td>
              <td>{p.assigned}</td>
              <td>{p.installed ?? '—'}</td>
              <td><StatusPill label={p.status === 'over' ? `over by ${-p.gap}` : p.status === 'under' ? `short by ${p.gap}` : 'ok'} tone={p.status === 'under' ? 'red' : p.status === 'over' ? 'amber' : 'green'} /></td>
              <td>{p.unusedYearlyCost ? money(p.unusedYearlyCost, p.currency) : '—'}</td>
              <td>{money(p.yearlyCost, p.currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div>
        <h2 className="text-sm font-semibold mb-1">Cost per team</h2>
        <table className="text-sm">
          <thead className="text-left text-xs text-[color:var(--text-muted)]"><tr><th className="py-1 pr-6">Team</th><th className="pr-6">Seats</th><th>A year</th></tr></thead>
          <tbody>
            {data.perTeam.map((t) => (
              <tr key={t.teamId}><td className="py-0.5 pr-6">{t.team}</td><td className="pr-6">{t.seats}</td><td>{t.yearlyCost.map((c) => money(c.amount, c.currency)).join(' + ')}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-[color:var(--text-muted)]">Installed copies come from discovery reports, for licences that name the software they cover.</p>
    </div>
  );
}

function SettingsTab() {
  const { token } = useAuth();
  const [v, setV] = useState<string>('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (token) void licenceApi.settings(token).then((r) => r.success && r.data && setV(r.data.licenceApprovalAbove === null ? '' : String(r.data.licenceApprovalAbove)));
  }, [token]);
  return (
    <div className="max-w-md space-y-2">
      <Field label="Renewal decisions changing the yearly cost by more than this need approval (empty for never)">
        <TextInput type="number" min={0} value={v} onChange={(e) => setV(e.target.value)} />
      </Field>
      <PrimaryButton onClick={() => token && void licenceApi.saveSettings({ licenceApprovalAbove: v === '' ? null : Number(v) }, token).then((r) => setMsg(r.success ? 'Saved' : r.message ?? 'Could not save'))}>Save</PrimaryButton>
      {msg && <p className="text-xs">{msg}</p>}
      <p className="text-xs text-[color:var(--text-muted)]">Approvals uses the chain for licence renewals when one is set up in Approvals; otherwise someone who manages licences approves.</p>
    </div>
  );
}

export default function LicenceManagement() {
  const params = new URLSearchParams(window.location.search);
  const [tab, setTab] = useState<Tab>(params.get('decision') ? 'renewals' : 'seats');
  return (
    <SectionPage title="Licence management" subtitle="Who gets seats and how, reclaiming unused seats, renewal decisions and compliance.">
      <div className="flex flex-wrap gap-2 text-xs">
        {([['seats', 'Seats and rules'], ['reclaim', 'Reclaim'], ['renewals', 'Renewals'], ['compliance', 'Compliance'], ['settings', 'Settings']] as const).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-full px-3 py-1 ${tab === k ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)]'}`}>{l}</button>
        ))}
      </div>
      {tab === 'seats' && <SeatsTab />}
      {tab === 'reclaim' && <ReclaimTab />}
      {tab === 'renewals' && <RenewalsTab />}
      {tab === 'compliance' && <ComplianceTab />}
      {tab === 'settings' && <SettingsTab />}
    </SectionPage>
  );
}
