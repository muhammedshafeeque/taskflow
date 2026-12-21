import { useState } from 'react';
import { Link } from 'react-router-dom';
import { FiCheckCircle, FiChevronDown } from 'react-icons/fi';
import { coreApi, meetingsApi, type Meeting, type MeetingItem, type MeetingProjectOptions } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, PrimaryButton, Select, StatusPill, TextArea, TextInput } from '../moduleKit';
import { PersonSelect } from '../people';
import { CONFIDENCE, KINDS, blockedNow, ready, type Edits } from './meetingFormat';

/** The checklist: tick what should exist, change anything first. Nothing is created until the button is pressed (AUT-108). */
export function MeetingReview({ meeting, token, onChange }: { meeting: Meeting; token: string; onChange: (m: Meeting) => void }) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [edits, setEdits] = useState<Record<string, Edits>>({});
  const [loaded, setLoaded] = useState<Record<string, MeetingProjectOptions>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const details = new Map([...meeting.projectDetails.map((p) => [p.id, p] as const), ...Object.entries(loaded)]);
  const items = meeting.items.map((i) => ({ ...i, ...(i.status === 'created' ? {} : edits[i.id]) }));
  const missing = [...new Set(items.map((i) => i.projectId).filter((p): p is string => Boolean(p) && !details.has(p!)))];
  useLoad(missing.length ? missing.join(',') : null, async (active) => {
    const got = await Promise.all(missing.map((p) => meetingsApi.project(p, token)));
    if (active()) setLoaded((l) => ({ ...l, ...Object.fromEntries(got.flatMap((r) => (r.success && r.data ? [[r.data.id, r.data]] : []))) }));
  });

  const blocked = new Map(items.map((i) => [i.id, blockedNow(i, meeting, details.get(i.projectId ?? ''))]));
  const chosen = items.filter((i) => ticked.has(i.id) && i.status !== 'created' && !blocked.get(i.id));
  const allReady = items.filter((i) => ready(i, blocked.get(i.id)));
  const recap = chosen.some((i) => i.kind === 'recap');

  const edit = (id: string, patch: Edits) => setEdits((e) => ({ ...e, [id]: { ...e[id], ...patch } }));
  const tick = (id: string, on: boolean) =>
    setTicked((t) => {
      const next = new Set(t);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const create = async () => {
    setBusy(true);
    setError('');
    const r = await meetingsApi.create(meeting.id, chosen.map((i) => ({ id: i.id, ...edits[i.id] })), token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not create these items');
    setTicked(new Set());
    // Changes to items that were created are saved with them; the rest stay on screen.
    const done = new Set(r.data.items.filter((i) => i.status === 'created').map((i) => i.id));
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([id]) => !done.has(id))));
    onChange(r.data);
  };

  return (
    <div className="space-y-6 pb-24">
      {KINDS.map(({ kind, title, note }) => {
        const rows = items.filter((i) => i.kind === kind);
        if (!rows.length) return null;
        return (
          <section key={kind} aria-label={title} className="space-y-2">
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 className="text-sm font-semibold">{title}</h2>
              <p className="text-xs text-[color:var(--text-muted)]">{note}</p>
            </div>
            <ul className="space-y-2">
              {rows.map((i) => (
                <ItemCard key={i.id} item={i} meeting={meeting} token={token} project={details.get(i.projectId ?? '')} blocked={blocked.get(i.id) ?? null} ticked={ticked.has(i.id)} busy={busy} onTick={(on) => tick(i.id, on)} onEdit={(p) => edit(i.id, p)} />
              ))}
            </ul>
          </section>
        );
      })}
      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-3 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-3 shadow-lg">
        <PrimaryButton disabled={busy || !chosen.length} onClick={() => void create()}>
          {busy ? 'Creating…' : chosen.length ? `Create ${chosen.length} item${chosen.length === 1 ? '' : 's'}${recap ? ' and email the customer' : ''}` : 'Tick what to create'}
        </PrimaryButton>
        {allReady.length > 0 && (
          <GhostButton disabled={busy} onClick={() => setTicked((t) => new Set([...t, ...allReady.map((i) => i.id)]))}>Tick all that are ready ({allReady.length})</GhostButton>
        )}
        {ticked.size > 0 && <GhostButton disabled={busy} onClick={() => setTicked(new Set())}>Clear</GhostButton>}
        {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      </div>
    </div>
  );
}

function ItemCard({ item: i, meeting, token, project, blocked, ticked, busy, onTick, onEdit }: {
  item: MeetingItem; meeting: Meeting; token: string; project: MeetingProjectOptions | undefined; blocked: { why: string; access: boolean } | null; ticked: boolean; busy: boolean; onTick: (on: boolean) => void; onEdit: (p: Edits) => void;
}) {
  const [open, setOpen] = useState(false);
  const person = [...(project?.members ?? []), ...i.personChoices].find((p) => p.id === i.personId)?.name ?? (i.personId ? i.personText : '');
  const facts = [
    i.kind !== 'doc' && i.kind !== 'recap' && i.kind !== 'decision' ? person || (i.personText ? `“${i.personText}”: who is that?` : 'Nobody named') : i.kind === 'decision' ? i.personText : '',
    i.dueDate ? `due ${i.dueDate}` : '',
    i.kind === 'follow_up' ? i.recordTitle : i.kind === 'doc' ? meeting.spaces.find((s) => s.id === i.spaceId)?.name : meeting.projects.find((p) => p.id === i.projectId)?.key,
    i.kind === 'issue' ? i.issueType : '',
    i.kind === 'issue' ? project?.sprints.find((s) => s.id === i.sprintId)?.name : '',
  ].filter(Boolean);

  if (i.status === 'created' && i.result) {
    return (
      <li className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3">
        <FiCheckCircle className="mt-0.5 shrink-0 text-emerald-500" aria-label="Created" />
        <div className="min-w-0 text-sm">
          <Link to={i.result.link} className="font-medium text-[color:var(--accent)] hover:underline">{i.result.label}</Link>
          {i.result.label !== i.title && <span className="ml-2 text-[color:var(--text-muted)]">{i.title}</span>}
        </div>
      </li>
    );
  }
  return (
    <li className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3">
      <div className="flex items-start gap-3">
        <input type="checkbox" className="mt-1" aria-label={`Create: ${i.title}`} checked={ticked && !blocked} disabled={busy || Boolean(blocked) || i.status === 'creating'} onChange={(e) => onTick(e.target.checked)} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{i.title}</p>
          {facts.length > 0 && <p className="text-xs text-[color:var(--text-muted)]">{facts.join(' · ')}</p>}
          {i.quote && <p className="mt-1 text-xs italic text-[color:var(--text-muted)]">“{i.quote}”</p>}
          {blocked && <p className={`mt-1 text-xs ${blocked.access ? 'text-rose-500' : 'text-amber-600'}`}>{blocked.why}</p>}
          {!blocked && i.personChoices.length > 0 && <p className="mt-1 text-xs text-amber-600">“{i.personText}” could be {i.personChoices.map((p) => p.name).join(', ')}. Check the owner.</p>}
          {i.duplicates.map((d) => (
            <p key={d.id} className="mt-1 text-xs text-amber-600">
              May already exist: <Link className="underline" to={`/projects/${i.projectId}/issues/${encodeURIComponent(d.key ?? d.id)}`}>{d.key} {d.title}</Link> ({d.status})
            </p>
          ))}
          {i.error && <p role="alert" className="mt-1 text-xs text-rose-500">{i.error}</p>}
        </div>
        {i.kind !== 'doc' && i.kind !== 'recap' && <StatusPill label={CONFIDENCE[i.confidence]} tone={i.confidence === 'high' ? 'green' : i.confidence === 'medium' ? 'blue' : 'amber'} />}
        <button type="button" aria-expanded={open} aria-label={`Edit: ${i.title}`} onClick={() => setOpen(!open)} className="shrink-0 rounded p-1 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]">
          <FiChevronDown className={open ? 'rotate-180' : ''} />
        </button>
      </div>
      {open && <ItemForm item={i} meeting={meeting} token={token} project={project} onEdit={onEdit} />}
    </li>
  );
}

function ItemForm({ item: i, meeting, token, project, onEdit }: { item: MeetingItem; meeting: Meeting; token: string; project: MeetingProjectOptions | undefined; onEdit: (p: Edits) => void }) {
  const [people, setPeople] = useState<Array<{ id: string; name: string }>>([]);
  useLoad(i.kind === 'follow_up' ? token : null, async (active) => {
    const r = await coreApi.people(token);
    if (active() && r.success && r.data) setPeople(r.data.map((p) => ({ id: p._id, name: p.name })));
  });
  const named = i.kind === 'issue' || i.kind === 'risk' || i.kind === 'follow_up';
  return (
    <div className="mt-3 space-y-3 border-t border-[color:var(--border-subtle)] pt-3">
      <Field label="Title"><TextInput maxLength={200} value={i.title} onChange={(e) => onEdit({ title: e.target.value })} /></Field>
      <Field label={i.kind === 'doc' ? 'Summary' : i.kind === 'recap' ? 'What the customer reads' : 'Detail'}>
        <TextArea rows={i.kind === 'recap' || i.kind === 'doc' ? 7 : 3} value={i.detail} onChange={(e) => onEdit({ detail: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {i.kind === 'follow_up' ? (
          <RecordPicker item={i} token={token} onEdit={onEdit} />
        ) : i.kind !== 'doc' ? (
          <Field label="Project">
            <Select value={i.projectId ?? ''} onChange={(e) => onEdit({ projectId: e.target.value || null, personId: null, sprintId: null, issueType: null, priority: null })}>
              <option value="">Choose…</option>
              {meeting.projects.map((p) => <option key={p.id} value={p.id}>{p.key} · {p.name}</option>)}
            </Select>
          </Field>
        ) : (
          <Field label="Space">
            <Select value={i.spaceId ?? ''} onChange={(e) => onEdit({ spaceId: e.target.value || null })}>
              <option value="">Choose…</option>
              {meeting.spaces.filter((s) => s.canEdit || s.id === i.spaceId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
        )}
        {named && (
          <div>
            <span className="mb-1 block text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Owner</span>
            <PersonSelect aria-label="Owner" value={i.personId ?? ''} clearValue="" onChange={(v) => onEdit({ personId: v || null })} people={i.kind === 'follow_up' ? people : (project?.members ?? [])} />
          </div>
        )}
        {named && <Field label={i.kind === 'risk' ? 'Review on' : 'Due'}><TextInput type="date" value={i.dueDate ?? ''} onChange={(e) => onEdit({ dueDate: e.target.value || null })} /></Field>}
        {i.kind === 'issue' && project && (
          <>
            <Field label="Type">
              <Select value={i.issueType ?? ''} onChange={(e) => onEdit({ issueType: e.target.value || null })}>
                <option value="">Default</option>
                {project.types.map((t) => <option key={t}>{t}</option>)}
              </Select>
            </Field>
            <Field label="Priority">
              <Select value={i.priority ?? ''} onChange={(e) => onEdit({ priority: e.target.value || null })}>
                <option value="">Default</option>
                {project.priorities.map((t) => <option key={t}>{t}</option>)}
              </Select>
            </Field>
            <Field label="Sprint">
              <Select value={i.sprintId ?? ''} onChange={(e) => onEdit({ sprintId: e.target.value || null })}>
                <option value="">Backlog</option>
                {project.sprints.map((s) => <option key={s.id} value={s.id}>{s.name}{s.status === 'active' ? ' (current)' : ''}</option>)}
              </Select>
            </Field>
          </>
        )}
        {i.kind === 'risk' &&
          (['probability', 'impact'] as const).map((k) => (
            <Field key={k} label={`${k === 'impact' ? 'Impact' : 'Probability'} (1 to 5)`}>
              <TextInput type="number" min={1} max={5} value={i[k] ?? 3} onChange={(e) => onEdit({ [k]: Number(e.target.value) })} />
            </Field>
          ))}
      </div>
    </div>
  );
}

function RecordPicker({ item, token, onEdit }: { item: MeetingItem; token: string; onEdit: (p: Edits) => void }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Array<{ type: 'deal' | 'account'; id: string; title: string }>>([]);
  useLoad(q.trim().length >= 2 ? q.trim() : null, async (active) => {
    await new Promise((r) => setTimeout(r, 250));
    if (!active()) return;
    const r = await meetingsApi.records(q.trim(), token);
    if (active()) setFound(r.success && r.data ? r.data : []);
  });
  return (
    <div className="relative">
      <Field label="Deal or account">
        <TextInput value={q} placeholder={item.recordTitle ?? 'Search…'} onChange={(e) => setQ(e.target.value)} />
      </Field>
      {q.trim().length >= 2 && (
        <ul className="absolute z-20 mt-1 max-h-52 w-full overflow-y-auto rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] py-1 shadow-lg">
          {found.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="w-full px-3 py-1.5 text-left text-sm hover:bg-[color:var(--bg-elevated)]"
                onClick={() => {
                  onEdit({ recordType: r.type, recordId: r.id, recordTitle: r.title });
                  setQ('');
                }}
              >
                {r.title} <span className="text-xs text-[color:var(--text-muted)]">{r.type}</span>
              </button>
            </li>
          ))}
          {!found.length && <li className="px-3 py-1.5 text-sm text-[color:var(--text-muted)]">Nothing found</li>}
        </ul>
      )}
    </div>
  );
}
