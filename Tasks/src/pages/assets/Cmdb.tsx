import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import {
  cmdbApi,
  type CiFieldDef,
  type CiImpact,
  type CiLifecycle,
  type CiRelationKind,
  type CiTickets,
  type CiType,
  type CmdbPickers,
  type ConfigItem,
  type ConfigItemDetail,
} from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import RecordLinksPanel from '../../components/RecordLinksPanel';
import { useRecordLinksParam } from '../../hooks/useRecordLinksParam';

/** CMDB (AUT-207): configuration items with their own fields per type, typed relations, and an impact view. */

const LIFECYCLES: CiLifecycle[] = ['planned', 'active', 'maintenance', 'retired'];
const lifecycleTone: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = { planned: 'blue', active: 'green', maintenance: 'amber', retired: 'slate' };
const RELATION_LABEL: Record<CiRelationKind, { out: string; in: string }> = {
  runs_on: { out: 'Runs on', in: 'Runs here' },
  depends_on: { out: 'Depends on', in: 'Needed by' },
  connects_to: { out: 'Connects to', in: 'Connected from' },
  part_of: { out: 'Part of', in: 'Made up of' },
};
const nameOf = (v: unknown) => (v && typeof v === 'object' && 'name' in (v as Record<string, unknown>) ? String((v as { name: string }).name) : '');
const idOf = (v: unknown) => (v && typeof v === 'object' ? String((v as { _id: string })._id) : v ? String(v) : '');

function tableWrap(children: React.ReactNode) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
      <table className="w-full text-sm">{children}</table>
    </div>
  );
}

function AttributeInput({ field, value, onChange }: { field: CiFieldDef; value: unknown; onChange: (v: unknown) => void }) {
  const label = `${field.label}${field.required ? ' *' : ''}`;
  if (field.type === 'list') {
    return (
      <Field label={label}>
        <Select value={String(value ?? '')} onChange={(e) => onChange(e.target.value)}>
          <option value="">—</option>
          {(field.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
        </Select>
      </Field>
    );
  }
  const type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text';
  return (
    <Field label={field.type === 'secret_ref' ? `${label} (where it is kept, e.g. vault://path)` : label}>
      <TextInput type={type} value={field.type === 'date' ? String(value ?? '').slice(0, 10) : String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function CiForm({ ci, types, pickers, onClose, onSaved }: { ci: Partial<ConfigItem>; types: CiType[]; pickers: CmdbPickers | null; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const [draft, setDraft] = useState<Record<string, unknown>>({
    ...ci,
    typeId: ci.typeId ?? types[0]?._id,
    ownerTeamId: idOf(ci.ownerTeamId),
    assetId: idOf(ci.assetId),
    customerOrgIds: (ci.customerOrgIds ?? []).map(idOf),
    projectIds: (ci.projectIds ?? []).map(idOf),
    monitorAppIds: (ci.monitorAppIds ?? []).map(idOf),
    monitorEnvironmentIds: (ci.monitorEnvironmentIds ?? []).map(idOf),
    autoIncident: Boolean(ci.autoIncident),
    // Masked secret references are not sent back unless changed.
    attributes: {},
  });
  const [error, setError] = useState('');
  const type = types.find((t) => t._id === draft.typeId);
  const attrs = (draft.attributes ?? {}) as Record<string, unknown>;
  const current = (ci.attributes ?? {}) as Record<string, unknown>;
  const set = (k: string, v: unknown) => setDraft({ ...draft, [k]: v });

  const save = async () => {
    if (!token) return;
    const body = { ...draft };
    delete body._id;
    const res = ci._id ? await cmdbApi.update(ci._id, body, token) : await cmdbApi.create(body, token);
    if (res.success) onSaved();
    else setError(res.message ?? 'Could not save');
  };

  const multi = (key: 'customerOrgIds' | 'projectIds' | 'monitorAppIds' | 'monitorEnvironmentIds', options: Array<{ _id: string; name: string }>, label: string) => (
    <Field label={label}>
      <select
        multiple
        className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm h-24"
        value={(draft[key] as string[]) ?? []}
        onChange={(e) => set(key, [...e.target.selectedOptions].map((o) => o.value))}
      >
        {options.map((o) => <option key={o._id} value={o._id}>{o.name}</option>)}
      </select>
    </Field>
  );

  return (
    <Modal title={ci._id ? `Edit ${ci.ciKey}` : 'Add configuration item'} onClose={onClose} wide footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><TextInput value={String(draft.name ?? '')} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="Type">
          <Select value={String(draft.typeId ?? '')} onChange={(e) => set('typeId', e.target.value)}>
            {types.map((t) => <option key={t._id} value={t._id}>{t.name}</option>)}
          </Select>
        </Field>
        <Field label="Lifecycle">
          <Select value={String(draft.lifecycle ?? 'active')} onChange={(e) => set('lifecycle', e.target.value)}>
            {LIFECYCLES.map((l) => <option key={l} value={l}>{l}</option>)}
          </Select>
        </Field>
        <Field label="Environment">
          <TextInput list="cmdb-envs" value={String(draft.environment ?? '')} onChange={(e) => set('environment', e.target.value)} />
          <datalist id="cmdb-envs">{(pickers?.environments ?? []).map((e) => <option key={e} value={e} />)}</datalist>
        </Field>
        <Field label="Hostname"><TextInput value={String(draft.hostname ?? '')} onChange={(e) => set('hostname', e.target.value)} /></Field>
        <Field label="Owner team">
          <Select value={String(draft.ownerTeamId ?? '')} onChange={(e) => set('ownerTeamId', e.target.value || null)}>
            <option value="">None</option>
            {(pickers?.teams ?? []).map((t) => <option key={t._id} value={t._id}>{t.name}</option>)}
          </Select>
        </Field>
        <Field label="Hardware asset">
          <Select value={String(draft.assetId ?? '')} onChange={(e) => set('assetId', e.target.value || null)}>
            <option value="">Not a tracked asset</option>
            {(pickers?.assets ?? []).map((a) => <option key={a._id} value={a._id}>{a.assetTag} · {a.name}</option>)}
          </Select>
        </Field>
        <div />
        {multi('customerOrgIds', pickers?.customers ?? [], 'Used by customers')}
        {multi('projectIds', pickers?.projects ?? [], 'Projects')}
        {multi('monitorAppIds', pickers?.monitorApps ?? [], 'Monitor apps')}
        {multi('monitorEnvironmentIds', pickers?.monitorEnvironments ?? [], 'Monitor environments')}
        <label className="col-span-2 flex items-start gap-2 text-[13px]">
          <input type="checkbox" className="mt-0.5" checked={Boolean(draft.autoIncident)} onChange={(e) => set('autoIncident', e.target.checked)} />
          <span>Open an incident when Monitor reports trouble
            <span className="block text-[11px] text-[color:var(--text-muted)]">Uptime failures, new errors and alerts on these apps and environments open one incident ticket on this item; later ones are added to it as notes.</span>
          </span>
        </label>
      </div>
      {type && type.fields.length > 0 && (
        <div className="grid grid-cols-2 gap-3 border-t border-[color:var(--border-subtle)] pt-3">
          {type.fields.map((f) => (
            <AttributeInput
              key={f.key}
              field={f}
              value={f.key in attrs ? attrs[f.key] : current[f.key]}
              onChange={(v) => set('attributes', { ...attrs, [f.key]: v })}
            />
          ))}
        </div>
      )}
      <Field label="Notes"><TextInput value={String(draft.notes ?? '')} onChange={(e) => set('notes', e.target.value)} /></Field>
    </Modal>
  );
}

/** Upstream on the left, the item in the middle, what it affects on the right, by distance. */
function ImpactGraph({ impact }: { impact: CiImpact }) {
  const W = 760;
  const colX = (depth: number) => W / 2 + depth * 170;
  const nodes = [
    { id: impact.ci._id, name: impact.ci.name, depth: 0 },
    ...impact.upstream.map((u) => ({ id: u._id, name: u.name, depth: -u.depth })),
    ...impact.downstream.map((d) => ({ id: d._id, name: d.name, depth: d.depth })),
  ].filter((n) => Math.abs(n.depth) <= 2);
  const byDepth = new Map<number, typeof nodes>();
  for (const n of nodes) byDepth.set(n.depth, [...(byDepth.get(n.depth) ?? []), n]);
  const pos = new Map<string, { x: number; y: number }>();
  let rows = 1;
  for (const [depth, list] of byDepth) {
    rows = Math.max(rows, list.length);
    list.forEach((n, i) => pos.set(n.id, { x: colX(depth), y: 30 + i * 48 }));
  }
  const H = 20 + rows * 48;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Impact graph">
      {impact.edges.filter((e) => pos.has(e.from) && pos.has(e.to)).map((e, i) => {
        const a = pos.get(e.from)!;
        const b = pos.get(e.to)!;
        return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="var(--border-subtle)" strokeWidth={1.5} strokeDasharray={e.kind === 'connects_to' ? '4 3' : undefined} />;
      })}
      {nodes.map((n) => {
        const p = pos.get(n.id)!;
        const tone = n.depth === 0 ? 'var(--accent)' : n.depth > 0 ? '#f43f5e' : '#0ea5e9';
        return (
          <g key={n.id}>
            <rect x={p.x - 70} y={p.y - 16} width={140} height={32} rx={8} fill="var(--bg-surface)" stroke={tone} strokeWidth={1.5} />
            <text x={p.x} y={p.y + 4} textAnchor="middle" fontSize={11} fill="var(--text-primary)">{n.name.length > 20 ? `${n.name.slice(0, 19)}…` : n.name}</text>
          </g>
        );
      })}
    </svg>
  );
}

function CiDetail({ id, items, onClose, onChanged, onEdit }: { id: string; items: ConfigItem[]; onClose: () => void; onChanged: () => void; onEdit: (ci: ConfigItemDetail) => void }) {
  const { token } = useAuth();
  const [ci, setCi] = useState<ConfigItemDetail | null>(null);
  const [impact, setImpact] = useState<CiImpact | null>(null);
  const [tab, setTab] = useState<'details' | 'impact' | 'tickets' | 'history' | 'links'>('details');
  const [tickets, setTickets] = useState<CiTickets | null>(null);
  const [grouping, setGrouping] = useState<{ ticketIds: string[]; message: string } | null>(null);
  const [groupResult, setGroupResult] = useState('');
  const [rel, setRel] = useState<{ kind: CiRelationKind; otherId: string; reverse: boolean }>({ kind: 'depends_on', otherId: '', reverse: false });
  const [error, setError] = useState('');

  const load = useCallback(() => {
    if (!token) return;
    cmdbApi.get(id, token).then((r) => r.success && r.data && setCi(r.data));
    cmdbApi.impact(id, token).then((r) => r.success && r.data && setImpact(r.data));
    cmdbApi.tickets(id, token).then((r) => r.success && r.data && setTickets(r.data));
  }, [id, token]);

  const group = async () => {
    if (!token || !grouping) return;
    const r = await cmdbApi.majorIncident(id, { ticketIds: grouping.ticketIds, message: grouping.message.trim() || undefined }, token);
    if (!r.success || !r.data) { setError(r.message ?? 'Could not group the tickets'); return; }
    setGroupResult(`Grouped ${r.data.grouped} ticket${r.data.grouped === 1 ? '' : 's'} under ${r.data.subject}${r.data.notified ? `, and sent the update on ${r.data.notified}` : ''}.`);
    setGrouping(null);
    load();
  };
  useEffect(load, [load]);

  const addRelation = async () => {
    if (!token || !rel.otherId) return;
    const body = rel.reverse ? { fromCiId: rel.otherId, toCiId: id, kind: rel.kind } : { fromCiId: id, toCiId: rel.otherId, kind: rel.kind };
    const res = await cmdbApi.addRelation(body, token);
    if (!res.success) setError(res.message ?? 'Could not add the relation');
    else { setError(''); setRel({ ...rel, otherId: '' }); load(); onChanged(); }
  };
  const removeRelation = async (relId: string) => {
    if (!token || !confirm('Remove this relation?')) return;
    await cmdbApi.removeRelation(relId, token);
    load();
  };

  if (!ci) return <Modal title="Configuration item" onClose={onClose}><ModuleLoader size="block" label="Loading…" /></Modal>;
  const fields = ci.type?.fields ?? [];
  return (
    <Modal title={`${ci.ciKey} · ${ci.name}`} onClose={onClose} wide footer={<><GhostButton onClick={() => onEdit(ci)}>Edit</GhostButton><PrimaryButton onClick={onClose}>Close</PrimaryButton></>}>
      <div className="flex gap-2 text-xs">
        {(['details', 'impact', 'tickets', 'history', 'links'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`rounded-full px-3 py-1 capitalize ${tab === t ? 'bg-[color:var(--accent)] text-white' : 'border border-[color:var(--border-subtle)]'}`}>{t}</button>
        ))}
      </div>
      {tab === 'details' && (
        <>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
            <p className="text-[color:var(--text-muted)]">Type</p><p>{ci.type?.name ?? ci.typeKey}</p>
            <p className="text-[color:var(--text-muted)]">Lifecycle</p><p><StatusPill label={ci.lifecycle} tone={lifecycleTone[ci.lifecycle]} /></p>
            <p className="text-[color:var(--text-muted)]">Environment</p><p>{ci.environment || '—'}</p>
            <p className="text-[color:var(--text-muted)]">Owner team</p><p>{nameOf(ci.ownerTeamId) || '—'}</p>
            <p className="text-[color:var(--text-muted)]">Asset</p><p>{ci.assetId && typeof ci.assetId === 'object' ? `${ci.assetId.assetTag} · ${ci.assetId.name}` : '—'}</p>
            <p className="text-[color:var(--text-muted)]">Customers</p><p>{(ci.customerOrgIds ?? []).map(nameOf).filter(Boolean).join(', ') || '—'}</p>
            <p className="text-[color:var(--text-muted)]">Projects</p><p>{(ci.projectIds ?? []).map(nameOf).filter(Boolean).join(', ') || '—'}</p>
            {fields.map((f) => (
              <div key={f.key} className="contents"><p className="text-[color:var(--text-muted)]">{f.label}</p><p>{ci.attributes?.[f.key] != null && ci.attributes[f.key] !== '' ? String(ci.attributes[f.key]) : '—'}</p></div>
            ))}
          </div>
          <div className="border-t border-[color:var(--border-subtle)] pt-3 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[color:var(--text-muted)]">Relations</p>
            {ci.relations.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No relations yet.</p>}
            {ci.relations.map((r) => (
              <div key={r._id} className="flex items-center justify-between text-sm">
                <span><span className="text-[color:var(--text-muted)]">{RELATION_LABEL[r.kind][r.direction]}</span> {r.other ? `${r.other.ciKey} · ${r.other.name}` : 'a removed item'}</span>
                <button onClick={() => removeRelation(r._id)} className="text-xs text-rose-500 hover:underline">Remove</button>
              </div>
            ))}
            {error && <p className="text-sm text-rose-500">{error}</p>}
            <div className="grid grid-cols-[1fr_1fr_auto] gap-2 items-end">
              <Field label="This item">
                <Select value={`${rel.reverse ? 'in' : 'out'}:${rel.kind}`} onChange={(e) => { const [d, k] = e.target.value.split(':'); setRel({ ...rel, reverse: d === 'in', kind: k as CiRelationKind }); }}>
                  {(Object.keys(RELATION_LABEL) as CiRelationKind[]).flatMap((k) => [
                    <option key={`out:${k}`} value={`out:${k}`}>{RELATION_LABEL[k].out.toLowerCase()}</option>,
                    <option key={`in:${k}`} value={`in:${k}`}>{RELATION_LABEL[k].in.toLowerCase()}</option>,
                  ])}
                </Select>
              </Field>
              <Field label="Item">
                <Select value={rel.otherId} onChange={(e) => setRel({ ...rel, otherId: e.target.value })}>
                  <option value="">Pick…</option>
                  {items.filter((i) => i._id !== id).map((i) => <option key={i._id} value={i._id}>{i.ciKey} · {i.name}</option>)}
                </Select>
              </Field>
              <PrimaryButton onClick={addRelation}>Add</PrimaryButton>
            </div>
          </div>
        </>
      )}
      {tab === 'impact' && impact && (
        <div className="space-y-3 text-sm">
          <ImpactGraph impact={impact} />
          <p className="text-[color:var(--text-muted)]">If {impact.ci.name} goes down:</p>
          <ul className="list-disc pl-5">
            {impact.downstream.length === 0 ? <li>No other items rely on it.</li> : impact.downstream.map((d) => <li key={d._id}>{d.ciKey} · {d.name}{d.via && d.depth > 1 ? <span className="text-[color:var(--text-muted)]"> (through {d.via})</span> : null}</li>)}
          </ul>
          <p className="font-medium">Customers affected</p>
          {impact.customers.length === 0 ? <p className="text-[color:var(--text-muted)]">None recorded.</p> : impact.customers.map((c) => (
            <div key={c._id}>
              <Link to={`/customers/${c._id}`} className="text-[color:var(--accent)] hover:underline">{c.name}</Link>
              {c.contracts.map((k) => <p key={k._id} className="text-xs text-[color:var(--text-muted)] pl-3">Contract {k.title}{k.sla ? ` · SLA ${k.sla}` : ''}</p>)}
            </div>
          ))}
          <p className="font-medium">Projects</p>
          <p>{impact.projects.length ? impact.projects.map((p) => p.name).join(', ') : <span className="text-[color:var(--text-muted)]">None recorded.</span>}</p>
          <p className="font-medium">Open tickets</p>
          {impact.openTickets.length === 0 ? <p className="text-[color:var(--text-muted)]">None open.</p> : impact.openTickets.map((t) => (
            <p key={t._id}><Link to={`/service/tickets?ticket=${t._id}`} className="text-[color:var(--accent)] hover:underline">{t.subject}</Link> <span className="text-xs text-[color:var(--text-muted)]">{t.status} · {t.priority}</span></p>
          ))}
          <p className="font-medium">It relies on</p>
          <p>{impact.upstream.length ? impact.upstream.map((u) => u.name).join(', ') : <span className="text-[color:var(--text-muted)]">Nothing recorded.</span>}</p>
        </div>
      )}
      {tab === 'tickets' && tickets && (
        <div className="space-y-3 text-sm">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-[color:var(--border-subtle)] p-3"><p className="text-[11px] text-[color:var(--text-muted)]">Incidents ({tickets.days} days)</p><p className="text-lg font-semibold">{tickets.reliability.incidents}</p></div>
            <div className="rounded-xl border border-[color:var(--border-subtle)] p-3"><p className="text-[11px] text-[color:var(--text-muted)]">Mean time to repair</p><p className="text-lg font-semibold">{tickets.reliability.mttrHours === null ? '—' : `${tickets.reliability.mttrHours} h`}</p></div>
            <div className="rounded-xl border border-[color:var(--border-subtle)] p-3"><p className="text-[11px] text-[color:var(--text-muted)]">Mean time between failures</p><p className="text-lg font-semibold">{tickets.reliability.mtbfHours === null ? '—' : `${tickets.reliability.mtbfHours} h`}</p></div>
          </div>
          {groupResult && <p className="text-emerald-500">{groupResult}</p>}
          {error && <p className="text-rose-500">{error}</p>}
          {tickets.tickets.length === 0 ? <p className="text-[color:var(--text-muted)]">No tickets on this item.</p> : (
            <ul className="divide-y divide-[color:var(--border-subtle)]">
              {tickets.tickets.map((t) => (
                <li key={t._id} className="flex items-center justify-between py-2 gap-2">
                  <span className="flex items-center gap-2 min-w-0">
                    {grouping && ['open', 'pending', 'in_progress'].includes(t.status) && !t.isIncident && (
                      <input type="checkbox" checked={grouping.ticketIds.includes(t._id)} onChange={(e) => setGrouping({ ...grouping, ticketIds: e.target.checked ? [...grouping.ticketIds, t._id] : grouping.ticketIds.filter((x) => x !== t._id) })} />
                    )}
                    <Link to={`/service/tickets?ticket=${t._id}`} className="truncate text-[color:var(--accent)] hover:underline">{t.subject}</Link>
                    {t.isIncident && <StatusPill label="incident" tone="red" />}
                    {t.parentTicketId && <span className="text-[11px] text-[color:var(--text-muted)]">grouped</span>}
                  </span>
                  <span className="text-[11px] text-[color:var(--text-muted)] whitespace-nowrap">{t.status} · {new Date(t.createdAt).toLocaleDateString()}</span>
                </li>
              ))}
            </ul>
          )}
          {!grouping ? (
            <GhostButton onClick={() => setGrouping({ ticketIds: tickets.tickets.filter((t) => ['open', 'pending', 'in_progress'].includes(t.status) && !t.isIncident && !t.parentTicketId).map((t) => t._id), message: '' })}>Group open tickets under an incident</GhostButton>
          ) : (
            <div className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3">
              <p className="text-[12px] text-[color:var(--text-muted)]">The ticked tickets go under this item's open incident, or a new one. The incident lists every customer the impact view shows as affected.</p>
              <Field label="Update for customers on these tickets (optional, sent as a public reply)"><TextInput value={grouping.message} onChange={(e) => setGrouping({ ...grouping, message: e.target.value })} /></Field>
              <div className="flex gap-2"><PrimaryButton onClick={group} disabled={!grouping.ticketIds.length}>Group {grouping.ticketIds.length}</PrimaryButton><GhostButton onClick={() => setGrouping(null)}>Cancel</GhostButton></div>
            </div>
          )}
          <Link to={`/service/tickets?affectedCiId=${id}`} className="text-[12px] text-[color:var(--accent)] hover:underline">Open these in the service desk</Link>
        </div>
      )}
      {tab === 'history' && (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {ci.history.length === 0 && <li className="py-2 text-[color:var(--text-muted)]">No history yet.</li>}
          {ci.history.map((h) => (
            <li key={h._id} className="py-2">
              <p>{h.summary}</p>
              <p className="text-[11px] text-[color:var(--text-muted)]">{new Date(h.at).toLocaleString()}{h.actorId ? ` · ${h.actorId.name}` : ''}</p>
            </li>
          ))}
        </ul>
      )}
      {tab === 'links' && <RecordLinksPanel type="ci" id={ci._id} />}
    </Modal>
  );
}

function TypesManager({ types, onClose, onSaved }: { types: CiType[]; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const [editing, setEditing] = useState<Partial<CiType> | null>(null);
  const [error, setError] = useState('');
  const save = async () => {
    if (!token || !editing) return;
    const body = { name: editing.name, description: editing.description, expiryField: editing.expiryField ?? '', fields: editing.fields ?? [] };
    const res = editing._id ? await cmdbApi.updateType(editing._id, body, token) : await cmdbApi.createType(body, token);
    if (res.success) { setEditing(null); setError(''); onSaved(); } else setError(res.message ?? 'Could not save');
  };
  const remove = async (t: CiType) => {
    if (!token || !confirm(`Delete the type ${t.name}?`)) return;
    const res = await cmdbApi.deleteType(t._id, token);
    if (!res.success) setError(res.message ?? 'Could not delete');
    else onSaved();
  };
  const fields = editing?.fields ?? [];
  const setField = (i: number, patch: Partial<CiFieldDef>) => setEditing({ ...editing, fields: fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });
  return (
    <Modal title={editing ? (editing._id ? `Edit ${editing.name}` : 'New type') : 'Configuration item types'} onClose={onClose} wide footer={editing ? <><GhostButton onClick={() => setEditing(null)}>Back</GhostButton><PrimaryButton onClick={save}>Save type</PrimaryButton></> : <PrimaryButton onClick={() => setEditing({ name: '', fields: [] })}>+ New type</PrimaryButton>}>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {!editing ? (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {types.map((t) => (
            <li key={t._id} className="flex items-center justify-between py-2">
              <span><span className="font-medium">{t.name}</span> <span className="text-xs text-[color:var(--text-muted)]">{t.fields.length} fields · {t.ciCount ?? 0} items</span></span>
              <span className="space-x-3 text-xs">
                <button onClick={() => setEditing(t)} className="text-[color:var(--accent)] hover:underline">Edit</button>
                <button onClick={() => remove(t)} className="text-rose-500 hover:underline">Delete</button>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <Field label="Name"><TextInput value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></Field>
          {fields.map((f, i) => (
            <div key={i} className="grid grid-cols-[1fr_8rem_1fr_auto_auto] gap-2 items-end">
              <Field label="Field"><TextInput value={f.label} onChange={(e) => setField(i, { label: e.target.value })} /></Field>
              <Field label="Kind">
                <Select value={f.type} onChange={(e) => setField(i, { type: e.target.value as CiFieldDef['type'] })}>
                  <option value="text">Text</option><option value="number">Number</option><option value="date">Date</option><option value="list">List</option><option value="secret_ref">Secret reference</option>
                </Select>
              </Field>
              <Field label="Choices (lists)"><TextInput disabled={f.type !== 'list'} value={(f.options ?? []).join(', ')} onChange={(e) => setField(i, { options: e.target.value.split(',').map((x) => x.trim()) })} /></Field>
              <label className="text-xs flex items-center gap-1 pb-2"><input type="checkbox" checked={Boolean(f.required)} onChange={(e) => setField(i, { required: e.target.checked })} />Required</label>
              <button className="text-xs text-rose-500 pb-2" onClick={() => setEditing({ ...editing, fields: fields.filter((_, j) => j !== i) })}>Remove</button>
            </div>
          ))}
          <GhostButton onClick={() => setEditing({ ...editing, fields: [...fields, { key: '', label: '', type: 'text' }] })}>+ Field</GhostButton>
          <Field label="Expiry reminders from">
            <Select value={editing.expiryField ?? ''} onChange={(e) => setEditing({ ...editing, expiryField: e.target.value })}>
              <option value="">No expiry</option>
              {fields.filter((f) => f.type === 'date' && f.key).map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </Select>
          </Field>
        </>
      )}
    </Modal>
  );
}

export default function Cmdb() {
  const { token } = useAuth();
  const [openId, setOpenId] = useRecordLinksParam('ci');
  const [items, setItems] = useState<ConfigItem[]>([]);
  const [types, setTypes] = useState<CiType[]>([]);
  const [pickers, setPickers] = useState<CmdbPickers | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState({ type: '', search: '', includeRetired: '' });
  const [editing, setEditing] = useState<Partial<ConfigItem> | null>(null);
  const [managingTypes, setManagingTypes] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    cmdbApi.list(token, filter).then((r) => { setLoading(false); if (r.success && r.data) setItems(r.data); });
  }, [token, filter]);
  const loadTypes = useCallback(() => {
    if (!token) return;
    cmdbApi.types(token).then((r) => r.success && r.data && setTypes(r.data));
  }, [token]);
  useEffect(load, [load]);
  useEffect(loadTypes, [loadTypes]);
  useEffect(() => { if (token) cmdbApi.pickers(token).then((r) => r.success && r.data && setPickers(r.data)); }, [token]);

  const typeName = useMemo(() => new Map(types.map((t) => [t.key, t.name])), [types]);
  const remove = async (ci: ConfigItem) => {
    if (!token || !confirm(`Delete ${ci.ciKey} ${ci.name} and its relations?`)) return;
    await cmdbApi.remove(ci._id, token);
    load();
  };

  return (
    <SectionPage
      title="Configuration items"
      subtitle="Servers, applications, databases, services, domains and certificates, how they depend on each other, and who is affected when one fails."
      toolbar={
        <div className="flex gap-2">
          <Select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
            <option value="">All types</option>
            {types.map((t) => <option key={t._id} value={t.key}>{t.name}</option>)}
          </Select>
          <TextInput placeholder="Search" value={filter.search} onChange={(e) => setFilter({ ...filter, search: e.target.value })} />
          <label className="text-xs flex items-center gap-1 whitespace-nowrap"><input type="checkbox" checked={filter.includeRetired === 'true'} onChange={(e) => setFilter({ ...filter, includeRetired: e.target.checked ? 'true' : '' })} />Retired</label>
          <GhostButton onClick={() => setManagingTypes(true)}>Types</GhostButton>
          <PrimaryButton onClick={() => setEditing({ lifecycle: 'active' })} disabled={!types.length}>+ Add item</PrimaryButton>
        </div>
      }
    >
      {loading ? <ModuleLoader size="block" label="Loading configuration items…" /> : items.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No configuration items yet.</p>
      ) : (
        tableWrap(
          <>
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Item</th>
                <th className="text-left px-4 py-2.5 font-medium">Type</th>
                <th className="text-left px-4 py-2.5 font-medium">Environment</th>
                <th className="text-left px-4 py-2.5 font-medium">Owner</th>
                <th className="text-left px-4 py-2.5 font-medium">Customers</th>
                <th className="text-left px-4 py-2.5 font-medium">Lifecycle</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {items.map((ci) => (
                <tr key={ci._id} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)]">
                  <td className="px-4 py-2.5"><button onClick={() => setOpenId(ci._id)} className="text-left"><p className="font-medium hover:underline">{ci.name}</p><p className="text-[11px] text-[color:var(--text-muted)]">{ci.ciKey}{ci.hostname ? ` · ${ci.hostname}` : ''}{ci.expiresOn ? ` · expires ${new Date(ci.expiresOn).toLocaleDateString()}` : ''}</p></button></td>
                  <td className="px-4 py-2.5">{typeName.get(ci.typeKey) ?? ci.typeKey}</td>
                  <td className="px-4 py-2.5">{ci.environment || '—'}</td>
                  <td className="px-4 py-2.5">{nameOf(ci.ownerTeamId) || '—'}</td>
                  <td className="px-4 py-2.5">{(ci.customerOrgIds ?? []).map(nameOf).filter(Boolean).join(', ') || '—'}</td>
                  <td className="px-4 py-2.5"><StatusPill label={ci.lifecycle} tone={lifecycleTone[ci.lifecycle]} /></td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    <button onClick={() => setOpenId(ci._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Open</button>
                    <button onClick={() => remove(ci)} className="text-rose-500 hover:underline text-xs">Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </>
        )
      )}
      {editing && <CiForm ci={editing} types={types} pickers={pickers} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); loadTypes(); }} />}
      {openId && !editing && <CiDetail id={openId} items={items} onClose={() => setOpenId(null)} onChanged={load} onEdit={(ci) => setEditing(ci)} />}
      {managingTypes && <TypesManager types={types} onClose={() => setManagingTypes(false)} onSaved={loadTypes} />}
    </SectionPage>
  );
}
