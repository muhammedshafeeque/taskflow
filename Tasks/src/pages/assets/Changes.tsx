import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { api, changesApi, cmdbApi, type CmdbChange, type CmdbChangeDetail, type CmdbChangeSettings, type CmdbChangeTemplate, type ConfigItem } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { useRecordLinksParam } from '../../hooks/useRecordLinksParam';

/** Change management on configuration items (AUT-209). */

const STATUS_TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  draft: 'slate', pending_approval: 'amber', approved: 'blue', rejected: 'red', in_progress: 'amber', closed: 'green', cancelled: 'slate',
};
const RISK_TONE: Record<string, 'green' | 'amber' | 'red'> = { low: 'green', medium: 'amber', high: 'red' };
const label = (s: string) => s.replace(/_/g, ' ');
const nameOf = (v: unknown) => (v && typeof v === 'object' && 'name' in (v as object) ? String((v as { name: string }).name) : '');
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { _id: string })._id) : v ? String(v) : '');
const localInput = (iso?: string) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');

function ChangeForm({ change, items, templates, people, onClose, onSaved }: {
  change: Partial<CmdbChange>;
  items: ConfigItem[];
  templates: CmdbChangeTemplate[];
  people: Array<{ _id: string; name: string }>;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const { token } = useAuth();
  const [d, setD] = useState<Record<string, unknown>>({
    title: change.title ?? '',
    description: change.description ?? '',
    type: change.type ?? 'normal',
    templateId: idOf(change.templateId),
    ciIds: (change.ciIds ?? []).map(idOf),
    risk: change.risk ?? '',
    plan: change.plan ?? '',
    testPlan: change.testPlan ?? '',
    rollbackPlan: change.rollbackPlan ?? '',
    plannedStart: localInput(change.plannedStart),
    plannedEnd: localInput(change.plannedEnd),
    implementerId: idOf(change.implementerId),
  });
  const [error, setError] = useState('');
  const set = (k: string, v: unknown) => setD({ ...d, [k]: v });
  const save = async () => {
    if (!token) return;
    const body: Record<string, unknown> = { ...d };
    for (const k of ['plannedStart', 'plannedEnd'] as const) body[k] = d[k] ? new Date(String(d[k])).toISOString() : '';
    if (!body.risk) delete body.risk; // let the server suggest it from the impact view
    if (body.type !== 'standard') body.templateId = '';
    const r = change._id ? await changesApi.update(change._id, body, token) : await changesApi.create(body, token);
    if (r.success && r.data) onSaved(r.data._id);
    else setError(r.message ?? 'Could not save the change');
  };
  return (
    <Modal title={change._id ? `Edit ${change.changeKey}` : 'New change'} onClose={onClose} wide footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={save}>Save draft</PrimaryButton></>}>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <Field label="Title"><TextInput value={String(d.title)} onChange={(e) => set('title', e.target.value)} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Type">
          <Select value={String(d.type)} onChange={(e) => set('type', e.target.value)}>
            <option value="normal">Normal: needs approval</option>
            <option value="standard">Standard: from a pre-approved template</option>
            <option value="emergency">Emergency: allowed in a freeze, still approved</option>
          </Select>
        </Field>
        {d.type === 'standard' ? (
          <Field label="Template">
            <Select value={String(d.templateId)} onChange={(e) => set('templateId', e.target.value)}>
              <option value="">Pick…</option>
              {templates.filter((t) => t.active).map((t) => <option key={t._id} value={t._id}>{t.name}</option>)}
            </Select>
          </Field>
        ) : (
          <Field label="Risk">
            <Select value={String(d.risk)} onChange={(e) => set('risk', e.target.value)}>
              <option value="">Suggest from impact</option>
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
            </Select>
          </Field>
        )}
        <Field label="Planned start"><TextInput type="datetime-local" value={String(d.plannedStart)} onChange={(e) => set('plannedStart', e.target.value)} /></Field>
        <Field label="Planned end"><TextInput type="datetime-local" value={String(d.plannedEnd)} onChange={(e) => set('plannedEnd', e.target.value)} /></Field>
        <Field label="Affected items">
          <select multiple className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm h-28" value={d.ciIds as string[]} onChange={(e) => set('ciIds', [...e.target.selectedOptions].map((o) => o.value))}>
            {items.map((i) => <option key={i._id} value={i._id}>{i.ciKey} · {i.name}</option>)}
          </select>
        </Field>
        <Field label="Implementer">
          <Select value={String(d.implementerId)} onChange={(e) => set('implementerId', e.target.value)}>
            <option value="">Not set</option>
            {people.map((p) => <option key={p._id} value={p._id}>{p.name}</option>)}
          </Select>
        </Field>
      </div>
      <Field label="What is changing and why"><TextArea rows={2} value={String(d.description)} onChange={(e) => set('description', e.target.value)} /></Field>
      <Field label="Plan"><TextArea rows={3} value={String(d.plan)} onChange={(e) => set('plan', e.target.value)} /></Field>
      <Field label="Test plan"><TextArea rows={2} value={String(d.testPlan)} onChange={(e) => set('testPlan', e.target.value)} /></Field>
      <Field label="Rollback plan"><TextArea rows={2} value={String(d.rollbackPlan)} onChange={(e) => set('rollbackPlan', e.target.value)} /></Field>
    </Modal>
  );
}

function ChangeDetail({ id, onClose, onChanged, onEdit }: { id: string; onClose: () => void; onChanged: () => void; onEdit: (c: CmdbChange) => void }) {
  const { token, user } = useAuth();
  const [c, setC] = useState<CmdbChangeDetail | null>(null);
  const [note, setNote] = useState('');
  const [result, setResult] = useState('successful');
  const [error, setError] = useState('');
  const load = useCallback(() => { if (token) changesApi.get(id, token).then((r) => r.success && r.data && setC(r.data)); }, [id, token]);
  useEffect(load, [load]);
  const act = async (action: 'submit' | 'start' | 'cancel' | 'close' | 'decide', data: Record<string, unknown> = {}) => {
    if (!token) return;
    const r = await changesApi.action(id, action, data, token);
    if (!r.success || !r.data) { setError(r.message ?? 'That did not work'); return; }
    setError(''); setNote(''); setC(r.data); onChanged();
  };
  if (!c) return <Modal title="Change" onClose={onClose}><ModuleLoader size="block" label="Loading…" /></Modal>;
  const mine = idOf(c.requestedBy) === user?.id;
  return (
    <Modal title={`${c.changeKey} · ${c.title}`} onClose={onClose} wide footer={<PrimaryButton onClick={onClose}>Close</PrimaryButton>}>
      <div className="flex flex-wrap gap-2 items-center">
        <StatusPill label={label(c.status)} tone={STATUS_TONE[c.status]} />
        <StatusPill label={`${c.risk} risk`} tone={RISK_TONE[c.risk]} />
        <span className="text-xs capitalize text-[color:var(--text-muted)]">{c.type} change{c.templateId ? ` · ${nameOf(c.templateId)}` : ''}</span>
        {c.result && <StatusPill label={label(c.result)} tone={c.result === 'successful' ? 'green' : 'red'} />}
      </div>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {c.freezes.length > 0 && <p className="text-sm text-rose-500">The planned window is in a freeze period: {c.freezes.join(', ')}.</p>}
      {c.conflicts.length > 0 && (
        <div className="text-sm text-amber-600">Other changes on the same items overlap: {c.conflicts.map((x) => `${x.changeKey} ${x.title} (${when(x.plannedStart)})`).join('; ')}.</div>
      )}
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
        <p className="text-[color:var(--text-muted)]">Window</p><p>{when(c.plannedStart)} to {when(c.plannedEnd)}</p>
        <p className="text-[color:var(--text-muted)]">Items</p><p>{c.ciIds.map((x) => (typeof x === 'object' ? <Link key={x._id} to={`/assets/cmdb?ci=${x._id}`} className="mr-2 text-[color:var(--accent)] hover:underline">{x.ciKey} {x.name}</Link> : null))}</p>
        <p className="text-[color:var(--text-muted)]">Impact</p>
        <p>{c.impactSummary ? `${c.impactSummary.items} items, ${c.impactSummary.customers} customers${c.impactSummary.customerNames.length ? ` (${c.impactSummary.customerNames.join(', ')})` : ''}, ${c.impactSummary.openTickets} open tickets` : '—'}{c.suggestedRisk && c.suggestedRisk !== c.risk ? ` · suggests ${c.suggestedRisk} risk` : ''}</p>
        <p className="text-[color:var(--text-muted)]">Raised by</p><p>{nameOf(c.requestedBy) || '—'}</p>
        <p className="text-[color:var(--text-muted)]">Implementer</p><p>{nameOf(c.implementerId) || '—'}</p>
        {c.decidedAt && <><p className="text-[color:var(--text-muted)]">Decision</p><p>{nameOf(c.decidedBy) || 'Pre-approved'} · {when(c.decidedAt)}{c.decisionNote ? ` · ${c.decisionNote}` : ''}</p></>}
      </div>
      {(['plan', 'testPlan', 'rollbackPlan'] as const).map((k) => c[k] ? (
        <div key={k} className="text-sm"><p className="text-[color:var(--text-muted)]">{k === 'plan' ? 'Plan' : k === 'testPlan' ? 'Test plan' : 'Rollback plan'}</p><p className="whitespace-pre-wrap">{c[k]}</p></div>
      ) : null)}
      {c.possiblyCaused.length > 0 && (
        <div className="text-sm">
          <p className="font-medium text-rose-500">Possibly caused by this change</p>
          {c.possiblyCaused.map((t) => <p key={t._id}><Link to={`/service/tickets?ticket=${t._id}`} className="text-[color:var(--accent)] hover:underline">{t.subject}</Link> <span className="text-xs text-[color:var(--text-muted)]">{t.isIncident ? 'incident · ' : ''}{when(t.createdAt)}</span></p>)}
        </div>
      )}
      <div className="border-t border-[color:var(--border-subtle)] pt-3 space-y-2">
        {['draft', 'rejected'].includes(c.status) && (
          <div className="flex gap-2"><GhostButton onClick={() => onEdit(c)}>Edit</GhostButton><PrimaryButton onClick={() => act('submit')}>{c.type === 'standard' ? 'Approve from template' : 'Send for approval'}</PrimaryButton></div>
        )}
        {c.status === 'pending_approval' && !mine && (
          <>
            <Field label="Note (needed to reject)"><TextInput value={note} onChange={(e) => setNote(e.target.value)} /></Field>
            <div className="flex gap-2"><PrimaryButton onClick={() => act('decide', { decision: 'approve', note })}>Approve</PrimaryButton><GhostButton onClick={() => act('decide', { decision: 'reject', note })}>Reject</GhostButton></div>
          </>
        )}
        {c.status === 'pending_approval' && mine && <p className="text-sm text-[color:var(--text-muted)]">Waiting for someone else to approve it.</p>}
        {c.status === 'approved' && <PrimaryButton onClick={() => act('start')}>Start the change</PrimaryButton>}
        {['approved', 'in_progress'].includes(c.status) && (
          <div className="grid grid-cols-[10rem_1fr_auto] gap-2 items-end">
            <Field label="Result">
              <Select value={result} onChange={(e) => setResult(e.target.value)}><option value="successful">Successful</option><option value="failed">Failed</option><option value="rolled_back">Rolled back</option></Select>
            </Field>
            <Field label="Close-out note"><TextInput value={note} onChange={(e) => setNote(e.target.value)} /></Field>
            <GhostButton onClick={() => act('close', { result, note })}>Close</GhostButton>
          </div>
        )}
        {['draft', 'pending_approval', 'approved', 'rejected'].includes(c.status) && (
          <button type="button" className="text-xs text-rose-500 hover:underline" onClick={() => confirm('Cancel this change?') && act('cancel', { note })}>Cancel the change</button>
        )}
      </div>
    </Modal>
  );
}

function SettingsModal({ onClose }: { onClose: () => void }) {
  const { token } = useAuth();
  const [s, setS] = useState<CmdbChangeSettings | null>(null);
  const [templates, setTemplates] = useState<CmdbChangeTemplate[]>([]);
  const [tpl, setTpl] = useState<Partial<CmdbChangeTemplate> | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (!token) return;
    changesApi.settings(token).then((r) => r.success && r.data && setS(r.data));
    changesApi.templates(token).then((r) => r.success && r.data && setTemplates(r.data));
  }, [token]);
  useEffect(load, [load]);
  const saveSettings = async () => {
    if (!token || !s) return;
    const r = await changesApi.saveSettings({ ...s, freezePeriods: s.freezePeriods.map((f) => ({ ...f, start: new Date(f.start).toISOString(), end: new Date(f.end).toISOString() })) }, token);
    if (r.success) { setError(''); onClose(); } else setError(r.message ?? 'Could not save');
  };
  const saveTpl = async () => {
    if (!token || !tpl) return;
    const r = await changesApi.saveTemplate(tpl, token);
    if (r.success) { setTpl(null); load(); } else setError(r.message ?? 'Could not save the template');
  };
  if (!s) return <Modal title="Change settings" onClose={onClose}><ModuleLoader size="block" label="Loading…" /></Modal>;
  return (
    <Modal title="Change settings" onClose={onClose} wide footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={saveSettings}>Save settings</PrimaryButton></>}>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <p className="text-xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)]">Freeze periods</p>
      <p className="text-xs text-[color:var(--text-muted)]">Normal and standard changes can't be planned in these windows. Emergency changes can.</p>
      {s.freezePeriods.map((f, i) => (
        <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] gap-2 items-end">
          <Field label="Name"><TextInput value={f.name} onChange={(e) => setS({ ...s, freezePeriods: s.freezePeriods.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} /></Field>
          <Field label="From"><TextInput type="datetime-local" value={localInput(f.start)} onChange={(e) => setS({ ...s, freezePeriods: s.freezePeriods.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)) })} /></Field>
          <Field label="To"><TextInput type="datetime-local" value={localInput(f.end)} onChange={(e) => setS({ ...s, freezePeriods: s.freezePeriods.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)) })} /></Field>
          <button type="button" className="text-xs text-rose-500 pb-2" onClick={() => setS({ ...s, freezePeriods: s.freezePeriods.filter((_, j) => j !== i) })}>Remove</button>
        </div>
      ))}
      <GhostButton onClick={() => setS({ ...s, freezePeriods: [...s.freezePeriods, { name: '', start: new Date().toISOString(), end: new Date(Date.now() + 86400000).toISOString() }] })}>+ Freeze period</GhostButton>
      <Field label="Hours after a change in which an incident on its items counts as possibly caused by it">
        <TextInput type="number" value={s.incidentWindowHours} onChange={(e) => setS({ ...s, incidentWindowHours: Number(e.target.value) })} />
      </Field>
      <div className="border-t border-[color:var(--border-subtle)] pt-3 space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)]">Standard change templates</p>
        {templates.map((t) => (
          <div key={t._id} className="flex items-center justify-between text-sm">
            <span>{t.name}{!t.active && <span className="text-xs text-[color:var(--text-muted)]"> (off)</span>}</span>
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setTpl(t)}>Edit</button>
          </div>
        ))}
        {tpl ? (
          <div className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3">
            <Field label="Name"><TextInput value={tpl.name ?? ''} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} /></Field>
            <Field label="Plan"><TextArea rows={2} value={tpl.plan ?? ''} onChange={(e) => setTpl({ ...tpl, plan: e.target.value })} /></Field>
            <Field label="Rollback plan"><TextArea rows={2} value={tpl.rollbackPlan ?? ''} onChange={(e) => setTpl({ ...tpl, rollbackPlan: e.target.value })} /></Field>
            <Field label="Only for item types (keys, comma separated; empty for any)"><TextInput value={(tpl.ciTypeKeys ?? []).join(', ')} onChange={(e) => setTpl({ ...tpl, ciTypeKeys: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} /></Field>
            <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={tpl.active !== false} onChange={(e) => setTpl({ ...tpl, active: e.target.checked })} />In use</label>
            <div className="flex gap-2"><PrimaryButton onClick={saveTpl}>Save template</PrimaryButton><GhostButton onClick={() => setTpl(null)}>Cancel</GhostButton></div>
          </div>
        ) : <GhostButton onClick={() => setTpl({ name: '', active: true, ciTypeKeys: [] })}>+ Template</GhostButton>}
      </div>
    </Modal>
  );
}

/** Next 8 weeks, day by day, with freeze periods marked. */
function ChangeCalendar({ onOpen }: { onOpen: (id: string) => void }) {
  const { token } = useAuth();
  const [data, setData] = useState<{ freezes: CmdbChangeSettings['freezePeriods']; changes: CmdbChange[] } | null>(null);
  const from = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); return d; }, []);
  const days = useMemo(() => Array.from({ length: 56 }, (_, i) => new Date(from.getTime() + i * 86400000)), [from]);
  useEffect(() => {
    if (!token) return;
    changesApi.calendar(token, from.toISOString(), new Date(from.getTime() + 56 * 86400000).toISOString()).then((r) => r.success && r.data && setData(r.data));
  }, [token, from]);
  if (!data) return <ModuleLoader size="block" label="Loading the calendar…" />;
  const on = (day: Date, s?: string, e?: string) => !!s && !!e && new Date(s).getTime() < day.getTime() + 86400000 && new Date(e).getTime() > day.getTime();
  return (
    <div className="grid grid-cols-7 gap-1 text-[11px]">
      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="px-1 text-[color:var(--text-muted)]">{d}</div>)}
      {days.map((day) => {
        const freeze = data.freezes.find((f) => on(day, f.start, f.end));
        const list = data.changes.filter((c) => on(day, c.plannedStart, c.plannedEnd));
        return (
          <div key={day.toISOString()} className={`min-h-[72px] rounded-lg border p-1 ${freeze ? 'border-rose-400/50 bg-rose-500/5' : 'border-[color:var(--border-subtle)]'}`}>
            <p className="text-[color:var(--text-muted)]">{day.getDate()}{freeze ? ` · ${freeze.name}` : ''}</p>
            {list.slice(0, 3).map((c) => (
              <button key={c._id} type="button" onClick={() => onOpen(c._id)} className="block w-full truncate text-left hover:underline" title={c.title}>
                <span className={c.status === 'approved' || c.status === 'in_progress' ? 'text-[color:var(--accent)]' : 'text-[color:var(--text-muted)]'}>{c.changeKey}</span> {c.title}
              </button>
            ))}
            {list.length > 3 && <p className="text-[color:var(--text-muted)]">+{list.length - 3} more</p>}
          </div>
        );
      })}
    </div>
  );
}

export default function Changes() {
  const { token } = useAuth();
  const [openId, setOpenId] = useRecordLinksParam('change');
  const [rows, setRows] = useState<CmdbChange[]>([]);
  const [items, setItems] = useState<ConfigItem[]>([]);
  const [templates, setTemplates] = useState<CmdbChangeTemplate[]>([]);
  const [people, setPeople] = useState<Array<{ _id: string; name: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('');
  const [view, setView] = useState<'list' | 'calendar'>('list');
  const [editing, setEditing] = useState<Partial<CmdbChange> | null>(null);
  const [settings, setSettings] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    changesApi.list(token, { status }).then((r) => { setLoading(false); if (r.success && r.data) setRows(r.data); });
  }, [token, status]);
  useEffect(load, [load]);
  useEffect(() => {
    if (!token) return;
    cmdbApi.list(token).then((r) => r.success && r.data && setItems(r.data));
    changesApi.templates(token).then((r) => r.success && r.data && setTemplates(r.data));
    api.get<Array<{ _id: string; name: string }>>('/core/people', token).then((r) => r.success && Array.isArray(r.data) && setPeople(r.data));
  }, [token, settings]);

  return (
    <SectionPage
      title="Changes"
      subtitle="Planned changes to servers, databases, certificates and other configuration items: risk, approval, schedule, freeze periods and close-out."
      toolbar={
        <div className="flex gap-2">
          <Select value={view} onChange={(e) => setView(e.target.value as 'list' | 'calendar')}><option value="list">List</option><option value="calendar">Calendar</option></Select>
          {view === 'list' && (
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All statuses</option>
              {['draft', 'pending_approval', 'approved', 'in_progress', 'closed', 'rejected', 'cancelled'].map((s) => <option key={s} value={s}>{label(s)}</option>)}
            </Select>
          )}
          <GhostButton onClick={() => setSettings(true)}>Settings</GhostButton>
          <PrimaryButton onClick={() => setEditing({ type: 'normal' })}>+ New change</PrimaryButton>
        </div>
      }
    >
      {view === 'calendar' ? <ChangeCalendar onOpen={setOpenId} /> : loading ? <ModuleLoader size="block" label="Loading changes…" /> : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No changes yet.</p>
      ) : (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr><th className="text-left px-4 py-2.5 font-medium">Change</th><th className="text-left px-4 py-2.5 font-medium">Items</th><th className="text-left px-4 py-2.5 font-medium">Window</th><th className="text-left px-4 py-2.5 font-medium">Risk</th><th className="text-left px-4 py-2.5 font-medium">Status</th></tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c._id} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)] cursor-pointer" onClick={() => setOpenId(c._id)}>
                  <td className="px-4 py-2.5"><p className="font-medium">{c.title}</p><p className="text-[11px] text-[color:var(--text-muted)]">{c.changeKey} · {c.type}</p></td>
                  <td className="px-4 py-2.5">{c.ciIds.map((x) => (typeof x === 'object' ? x.name : '')).filter(Boolean).join(', ') || '—'}</td>
                  <td className="px-4 py-2.5 text-[12px]">{when(c.plannedStart)}</td>
                  <td className="px-4 py-2.5"><StatusPill label={c.risk} tone={RISK_TONE[c.risk]} /></td>
                  <td className="px-4 py-2.5"><StatusPill label={label(c.status)} tone={STATUS_TONE[c.status]} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && <ChangeForm change={editing} items={items} templates={templates} people={people} onClose={() => setEditing(null)} onSaved={(id) => { setEditing(null); load(); setOpenId(id); }} />}
      {openId && !editing && <ChangeDetail id={openId} onClose={() => setOpenId(null)} onChanged={load} onEdit={(c) => setEditing(c)} />}
      {settings && <SettingsModal onClose={() => setSettings(false)} />}
    </SectionPage>
  );
}
