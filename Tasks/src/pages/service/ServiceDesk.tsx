import { useCallback, useEffect, useState } from 'react';
import AffectedItemsPicker from '../../components/AffectedItemsPicker';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { api, autopilotApi, projectsApi, serviceApi, type TicketAutopilotView, type ServiceTicket, type SupportLevel, type User, type ProjectSummary } from '../../lib/api';
import { StatusPill } from '../../components/moduleKit';
import { TicketReplySuggest } from '../../components/ai/AiPanels';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { PersonSelect, toPeople } from '../../components/people';
import { useLoad } from '../../lib/useLoad';
import { TicketAutopilot } from '../../components/service/TicketAutopilot';
import { canAny } from '../../utils/moduleAccess';
import RecordLinksPanel from '../../components/RecordLinksPanel';

const PRIORITY_TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  urgent: 'red', high: 'amber', medium: 'blue', low: 'slate',
};
const STATUS_TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate' | 'violet'> = {
  open: 'blue', pending: 'amber', in_progress: 'violet', resolved: 'green', closed: 'slate',
};

const QUEUES = ['portal', 'general', 'billing', 'dev', 'email'] as const;

function levelName(levels: SupportLevel[], key?: string): string | undefined {
  if (!key) return undefined;
  return levels.find((l) => l.key === key)?.name ?? key;
}

function LevelBadge({ levels, level }: { levels: SupportLevel[]; level?: string }) {
  if (!level || !levels.length) return null;
  const name = levelName(levels, level);
  return (
    <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400" title={name}>
      {level}
    </span>
  );
}

function assigneeName(a: ServiceTicket['assigneeId']): string | undefined {
  return a && typeof a === 'object' ? a.name : undefined;
}

function assigneeIdOf(a: ServiceTicket['assigneeId']): string {
  if (!a) return '';
  return typeof a === 'object' ? a._id : a;
}

function issueLabel(ticket: ServiceTicket): string | undefined {
  const li = ticket.linkedIssueId;
  if (!li) return undefined;
  if (typeof li === 'object') return li.key || li.title || li._id;
  return li;
}

/** Customer contacts to log a ticket for; empty for people who may only read tickets. */
function useTicketContacts() {
  const { token } = useAuth();
  const [contacts, setContacts] = useState<Array<{ _id: string; name: string; email?: string }>>([]);
  useLoad(token ?? null, async (active) => {
    const r = await serviceApi.ticketContacts(token!);
    if (active() && r.success) setContacts(r.data ?? []);
  });
  return contacts;
}

export default function ServiceDesk() {
  const { token } = useAuth();
  const [tickets, setTickets] = useState<ServiceTicket[]>([]);
  const [subject, setSubject] = useState('');
  const [queue, setQueue] = useState('general');
  const [priority, setPriority] = useState('medium');
  const [contactId, setContactId] = useState('');
  const [error, setError] = useState('');
  const contacts = useTicketContacts();
  const [statusFilter, setStatusFilter] = useState('');
  const [queueFilter, setQueueFilter] = useState('');
  // The open ticket lives in the URL (?ticket=…), so links from notifications and other pages open it directly.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedId = searchParams.get('ticket');
  const setSelectedId = (id: string | null) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id) next.set('ticket', id);
        else next.delete('ticket');
        return next;
      },
      { replace: true }
    );
  const [levels, setLevels] = useState<SupportLevel[]>([]);

  useEffect(() => {
    if (!token) return;
    serviceApi.supportLevels(token).then((r) => setLevels(r.success ? r.data?.escalation?.levels ?? [] : []));
  }, [token]);

  // Every ticket for one item or asset, or the tickets grouped under an incident, from links elsewhere (AUT-208).
  const itemFilter = {
    affectedCiId: searchParams.get('affectedCiId') ?? undefined,
    affectedAssetId: searchParams.get('affectedAssetId') ?? undefined,
    parentTicketId: searchParams.get('parentTicketId') ?? undefined,
    incidents: searchParams.get('incidents') ?? undefined,
  };
  const itemFilterKey = JSON.stringify(itemFilter);
  const clearItemFilter = () =>
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const k of ['affectedCiId', 'affectedAssetId', 'parentTicketId', 'incidents']) next.delete(k);
      return next;
    }, { replace: true });

  const load = useCallback(() => {
    if (!token) return;
    const params: Record<string, string> = {};
    if (statusFilter) params.status = statusFilter;
    if (queueFilter) params.queue = queueFilter;
    for (const [k, v] of Object.entries(JSON.parse(itemFilterKey) as Record<string, string | undefined>)) if (v) params[k] = v;
    serviceApi.listTickets(token, Object.keys(params).length ? params : undefined).then((res) => {
      if (res.success && res.data) setTickets(res.data as ServiceTicket[]);
    });
  }, [token, statusFilter, queueFilter, itemFilterKey]);

  useEffect(() => {
    load();
  }, [load]);

  const create = async () => {
    if (!token || !subject.trim()) return;
    const r = await serviceApi.createTicket({ subject: subject.trim(), queue, priority, ...(contactId ? { contactId } : {}) }, token);
    setError(r.success ? '' : (r.message ?? 'Could not create the ticket'));
    if (!r.success) return;
    setSubject('');
    setContactId('');
    load();
  };

  const updateStatus = async (id: string, status: string) => {
    if (!token) return;
    await serviceApi.updateTicket(id, { status }, token);
    load();
  };

  return (
    <div className="p-8 w-full px-4 sm:px-6 lg:px-8">
      <h1 className="text-xl font-semibold mb-1">Service desk</h1>
      <p className="text-sm text-[color:var(--text-muted)] mb-4">
        All ticket operations live here, including tickets created from customer portal approval.
      </p>
      <div className="flex flex-wrap gap-2 mb-6">
        <input
          className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm flex-1 min-w-[200px]"
          placeholder="New walk-in ticket subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') create(); }}
        />
        <select className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm" value={queue} onChange={(e) => setQueue(e.target.value)}>
          {QUEUES.map((q) => (
            <option key={q} value={q}>{q.charAt(0).toUpperCase() + q.slice(1)}</option>
          ))}
        </select>
        <select className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm" value={priority} onChange={(e) => setPriority(e.target.value)}>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
          <option value="urgent">Urgent</option>
        </select>
        <PersonSelect
          className="w-60"
          value={contactId}
          onChange={setContactId}
          people={toPeople(contacts)}
          specialOptions={[{ value: '', label: 'No customer contact' }]}
          clearValue=""
          aria-label="Customer contact"
        />
        <button type="button" onClick={create} className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm">
          Create ticket
        </button>
      </div>
      {error && <p className="-mt-4 mb-6 text-sm text-rose-500">{error}</p>}

      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        {['', 'open', 'in_progress', 'pending', 'resolved', 'closed'].map((s) => (
          <button
            key={s || 'all'}
            type="button"
            onClick={() => setStatusFilter(s)}
            className={`px-2.5 py-1 rounded-full border capitalize transition ${statusFilter === s ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
          >
            {s ? s.replace('_', ' ') : 'All status'}
          </button>
        ))}
      </div>
      <div className="mb-4 flex flex-wrap gap-2 text-xs">
        {['', ...QUEUES].map((q) => (
          <button
            key={q || 'allq'}
            type="button"
            onClick={() => setQueueFilter(q)}
            className={`px-2.5 py-1 rounded-full border capitalize transition ${queueFilter === q ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
          >
            {q || 'All queues'}
          </button>
        ))}
      </div>

      {Object.values(itemFilter).some(Boolean) && (
        <div className="mb-3 flex items-center gap-2 text-[13px]">
          <span className="text-[color:var(--text-muted)]">
            {itemFilter.parentTicketId ? 'Tickets grouped under an incident' : itemFilter.incidents ? 'Incidents only' : 'Tickets for one item'}
          </span>
          <button type="button" onClick={clearItemFilter} className="text-[color:var(--accent)] hover:underline">Show all tickets</button>
        </div>
      )}
      <div className="space-y-2">
        {tickets.map((t) => (
          <div
            key={t._id}
            onClick={() => setSelectedId(t._id)}
            className="rounded-xl border border-[color:var(--border-subtle)] p-4 flex justify-between items-center gap-4 cursor-pointer hover:border-[color:var(--accent)]/40 transition"
          >
            <div className="min-w-0">
              <p className="font-medium truncate">{t.subject}</p>
              <div className="flex items-center gap-2 mt-1 flex-wrap">
                <StatusPill label={t.status} tone={STATUS_TONE[t.status]} />
                <StatusPill label={t.priority} tone={PRIORITY_TONE[t.priority]} />
                <LevelBadge levels={levels} level={t.supportLevel} />
                <span className="text-[11px] text-[color:var(--text-muted)]">{t.queue}</span>
                {t.workClassification === 'billable_change' && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400">Billable change</span>
                )}
                {t.workClassification === 'fix' && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400">Fix</span>
                )}
                {t.customerRequestId && <span className="text-[11px] text-[color:var(--text-muted)]">Portal</span>}
                {t.isIncident && <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-400">Incident</span>}
                {[...(t.affectedCiIds ?? []).map((a) => (typeof a === 'object' ? a.ciKey : null)), ...(t.affectedAssetIds ?? []).map((a) => (typeof a === 'object' ? a.assetTag : null))].filter(Boolean).slice(0, 3).map((k) => (
                  <span key={k} className="text-[11px] text-[color:var(--text-muted)]">{k}</span>
                ))}
                {assigneeName(t.assigneeId) && <span className="text-[11px] text-[color:var(--text-muted)]">· {assigneeName(t.assigneeId)}</span>}
              </div>
            </div>
            <div className="flex gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
              {t.status === 'open' && (
                <button type="button" onClick={() => updateStatus(t._id, 'in_progress')} className="text-xs text-indigo-400">Start</button>
              )}
              {t.status === 'in_progress' && (
                <button type="button" onClick={() => updateStatus(t._id, 'resolved')} className="text-xs text-emerald-400">Resolve</button>
              )}
              {t.status === 'resolved' && (
                <button type="button" onClick={() => updateStatus(t._id, 'closed')} className="text-xs text-amber-400" title="Closing sends the satisfaction survey if CSAT is enabled in Service settings">Close</button>
              )}
            </div>
          </div>
        ))}
        {tickets.length === 0 && (
          <p className="text-sm text-[color:var(--text-muted)] py-10 text-center">No tickets.</p>
        )}
      </div>

      {selectedId && (
        <TicketDetail
          id={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={load}
          levels={levels}
          others={tickets.filter((x) => x._id !== selectedId && x.status !== 'closed')}
        />
      )}
    </div>
  );
}

function TicketDetail({ id, onClose, onChanged, others, levels }: { id: string; onClose: () => void; onChanged: () => void; others: ServiceTicket[]; levels: SupportLevel[] }) {
  const { token, user } = useAuth();
  const [ticket, setTicket] = useState<ServiceTicket | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [comment, setComment] = useState('');
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedReplies, setSavedReplies] = useState<{ _id: string; title: string; body: string }[]>([]);
  const [mergeInto, setMergeInto] = useState('');
  const contacts = useTicketContacts();

  useEffect(() => {
    if (!token) return;
    api.get<{ _id: string; title: string; body: string }[]>('/service/saved-replies', token).then((r) => setSavedReplies(Array.isArray(r.data) ? r.data : []));
  }, [token]);

  const [pilot, setPilot] = useState<TicketAutopilotView | null>(null);
  const [defectOpened, setDefectOpened] = useState(0);
  const { reload: reloadPilot } = useLoad(token ? `${token}|${id}` : null, async (active) => {
    // Triage of a new ticket takes a few seconds.
    for (let i = 0; i < 10 && active(); i++) {
      const r = await autopilotApi.ticket(id, token!);
      if (!active() || !r.success || !r.data) return;
      setPilot(r.data);
      if (r.data.triage?.status !== 'running' && r.data.article?.status !== 'running') return;
      await new Promise((next) => setTimeout(next, 3000));
    }
  });

  const merge = async (into = mergeInto) => {
    if (!token || !into || !confirm('Merge this ticket into the selected one? This ticket will be closed.')) return;
    const r = await api.post(`/service/tickets/${id}/merge`, { intoId: into }, token);
    if (!r.success) return alert(r.message);
    onChanged();
    onClose();
  };

  const reload = () => {
    if (!token) return;
    serviceApi.getTicket(id, token).then((r) => { if (r.success && r.data) setTicket(r.data as ServiceTicket); });
  };
  useEffect(reload, [id, token]);

  useEffect(() => {
    if (!token) return;
    // Workspace members (no user-admin permission needed to assign tickets).
    api.get<User[]>('/core/people', token).then((res) => {
      if (res.success && Array.isArray(res.data)) setUsers(res.data);
    });
  }, [token]);

  const addComment = async () => {
    if (!token || !comment.trim()) return;
    setBusy(true);
    const r = await serviceApi.addComment(id, { body: comment.trim(), internal }, token);
    setBusy(false);
    if (r.success && r.data) { setTicket(r.data as ServiceTicket); setComment(''); onChanged(); }
  };

  const [, setSearchParams] = useSearchParams();
  const patch = async (data: Partial<ServiceTicket> | Record<string, unknown>) => {
    if (!token) return;
    await serviceApi.updateTicket(id, data, token);
    reload();
    reloadPilot();
    onChanged();
  };

  const issue = issueLabel(ticket ?? { _id: '', subject: '', status: '', priority: '', queue: '' });

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <div className="w-full max-w-lg h-full overflow-y-auto bg-[color:var(--bg-surface)] border-l border-[color:var(--border-subtle)] p-6 animate-fade-in" onClick={(e) => e.stopPropagation()}>
        {!ticket ? (
          <ModuleLoader size="block" label="Loading ticket…" />
        ) : (
          <>
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-semibold">{ticket.subject}</h2>
              <button type="button" onClick={onClose} className="text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]">✕</button>
            </div>
            <div className="flex items-center gap-2 mt-2 flex-wrap">
              <StatusPill label={ticket.status} tone={STATUS_TONE[ticket.status]} />
              <StatusPill label={ticket.priority} tone={PRIORITY_TONE[ticket.priority]} />
              {ticket.supportLevel && levels.length > 0 && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400">
                  {ticket.supportLevel} · {levelName(levels, ticket.supportLevel)}
                </span>
              )}
              {ticket.workClassification === 'billable_change' && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400">Billable change</span>
              )}
              {ticket.workClassification === 'fix' && (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400">Fix</span>
              )}
              <span className="text-[11px] text-[color:var(--text-muted)]">{ticket.queue}</span>
              {others.length > 0 && ticket.status !== 'closed' && (
                <span className="ml-auto flex items-center gap-1 text-[11px]">
                  <select value={mergeInto} onChange={(e) => setMergeInto(e.target.value)} className="rounded border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-1 py-0.5 max-w-[12rem]">
                    <option value="">Merge into…</option>
                    {others.map((o) => (
                      <option key={o._id} value={o._id}>{o.subject}</option>
                    ))}
                  </select>
                  {mergeInto && <button type="button" onClick={() => void merge()} className="text-[color:var(--accent)]">Merge</button>}
                </span>
              )}
            </div>
            {ticket.description && <p className="mt-3 text-sm text-[color:var(--text-muted)] whitespace-pre-wrap">{ticket.description}</p>}

            <div className="mt-4 grid grid-cols-2 gap-2 text-[12px]">
              {ticket.accountId && typeof ticket.accountId === 'object' && (
                <div><span className="text-[color:var(--text-muted)]">Account</span><p className="font-medium">{ticket.accountId.name}</p></div>
              )}
              {ticket.contractId && typeof ticket.contractId === 'object' && (
                <div><span className="text-[color:var(--text-muted)]">Contract</span><p className="font-medium">{ticket.contractId.title}</p></div>
              )}
              {ticket.customerRequestId && (
                <div className="col-span-2">
                  <span className="text-[color:var(--text-muted)]">Portal request</span>
                  <p className="font-mono text-[11px] break-all">{String(ticket.customerRequestId)}</p>
                  <Link to="/admin/customer-requests" className="text-[color:var(--accent)] text-xs hover:underline">Approval queue</Link>
                </div>
              )}
              {ticket.accountId && typeof ticket.accountId === 'object' && (
                <div>
                  <span className="text-[color:var(--text-muted)]">CRM account</span>
                  <p>
                    <Link to={`/crm/accounts/${ticket.accountId._id}`} className="text-[color:var(--accent)] hover:underline">
                      {ticket.accountId.name}
                    </Link>
                  </p>
                </div>
              )}
              {ticket.projectId && typeof ticket.projectId === 'object' && (
                <div>
                  <span className="text-[color:var(--text-muted)]">Project</span>
                  <p>
                    <Link to={`/projects/${ticket.projectId._id}/dashboard`} className="text-[color:var(--accent)] hover:underline">
                      {ticket.projectId.key ?? ticket.projectId.name}
                    </Link>
                  </p>
                </div>
              )}
              {issue && (
                <div className="col-span-2">
                  <span className="text-[color:var(--text-muted)]">Project issue</span>
                  <p className="font-medium">{issue}</p>
                </div>
              )}
              {ticket.resolutionDueAt && (
                <div><span className="text-[color:var(--text-muted)]">Resolution due</span><p className={`font-medium ${new Date(ticket.resolutionDueAt) < new Date() && !ticket.resolvedAt ? 'text-rose-500' : ''}`}>{new Date(ticket.resolutionDueAt).toLocaleString()}</p></div>
              )}
              {ticket.firstResponseDueAt && (
                <div><span className="text-[color:var(--text-muted)]">First response due</span><p className="font-medium">{new Date(ticket.firstResponseDueAt).toLocaleString()}</p></div>
              )}
            </div>

            <div className="mt-4 space-y-2 text-sm">
              <label className="block text-[12px] text-[color:var(--text-muted)]">Status</label>
              <select
                className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2"
                value={ticket.status}
                onChange={(e) => patch({ status: e.target.value })}
              >
                {['open', 'pending', 'in_progress', 'resolved', 'closed'].map((s) => (
                  <option key={s} value={s}>{s.replace('_', ' ')}</option>
                ))}
              </select>
              <label className="block text-[12px] text-[color:var(--text-muted)]">Priority</label>
              <select
                className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2"
                value={ticket.priority}
                onChange={(e) => patch({ priority: e.target.value })}
              >
                {['low', 'medium', 'high', 'urgent'].map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
              <label className="block text-[12px] text-[color:var(--text-muted)]">Queue</label>
              <select
                className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2"
                value={ticket.queue}
                onChange={(e) => patch({ queue: e.target.value })}
              >
                {[...new Set([...QUEUES, ticket.queue])].map((q) => (
                  <option key={q} value={q}>{q}</option>
                ))}
              </select>
              <label className="block text-[12px] text-[color:var(--text-muted)]">Assignee</label>
              <PersonSelect
                value={assigneeIdOf(ticket.assigneeId)}
                onChange={(v) => patch({ assigneeId: (v || '') as ServiceTicket['assigneeId'] })}
                people={toPeople(users.filter((u) => u.enabled !== false))}
                specialOptions={[{ value: '', label: 'Unassigned' }]}
                clearValue=""
                aria-label="Assignee"
              />
              <label className="block text-[12px] text-[color:var(--text-muted)]">Customer contact</label>
              <PersonSelect
                value={typeof ticket.contactId === 'object' ? ticket.contactId._id : (ticket.contactId ?? '')}
                onChange={(v) => patch({ contactId: v || '' })}
                people={toPeople(contacts)}
                specialOptions={[{ value: '', label: 'No contact' }]}
                clearValue=""
                aria-label="Customer contact"
              />
              <label className="block text-[12px] text-[color:var(--text-muted)]">Affected items</label>
              <AffectedItemsPicker
                cis={ticket.affectedCiIds ?? []}
                assets={ticket.affectedAssetIds ?? []}
                contactId={typeof ticket.contactId === 'object' ? ticket.contactId._id : ticket.contactId}
                onChange={(next) => patch(next)}
              />
              {ticket.supportEndsOn && (
                <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-300">
                  Support for this customer ends on {new Date(ticket.supportEndsOn).toLocaleDateString()}: the contract renewal was lost.
                </p>
              )}
              {ticket.parentTicketId && typeof ticket.parentTicketId === 'object' && (
                <p className="text-[12px] text-[color:var(--text-muted)]">
                  Part of incident <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => setSearchParams((prev) => { const n = new URLSearchParams(prev); n.set('ticket', (ticket.parentTicketId as { _id: string })._id); return n; })}>{ticket.parentTicketId.subject}</button>
                </p>
              )}
              {ticket.isIncident && (
                <button type="button" className="text-[12px] text-[color:var(--accent)] hover:underline" onClick={() => setSearchParams((prev) => { const n = new URLSearchParams(prev); n.set('parentTicketId', ticket._id); return n; })}>Show the tickets grouped under this incident</button>
              )}
              <label className="flex items-start gap-2 pt-1 text-[13px]">
                <input type="checkbox" className="mt-0.5" checked={ticket.customerVisible !== false} onChange={(e) => patch({ customerVisible: e.target.checked })} />
                <span>
                  Visible to the customer
                  <span className="block text-[11px] text-[color:var(--text-muted)]">
                    The contact sees it in the portal and can reply and rate it. Off: nothing about this ticket is shown or sent to the customer.
                  </span>
                </span>
              </label>
            </div>

            {token && pilot && (
              <TicketAutopilot
                ticketId={id}
                view={pilot}
                token={token}
                done={ticket.status === 'resolved' || ticket.status === 'closed'}
                canUpdate={canAny(user, 'taskflow.service.ticket.update')}
                onView={setPilot}
                onTicketChanged={() => { reload(); onChanged(); }}
                onRaiseDefect={ticket.linkedIssueId ? undefined : () => setDefectOpened((n) => n + 1)}
                onMerge={(into) => void merge(into)}
              />
            )}
            <EscalationPanel key={defectOpened} startWithDefect={defectOpened > 0} defect={pilot?.triage?.defect ?? null} ticket={ticket} levels={levels} onDone={() => { setDefectOpened(0); reload(); reloadPilot(); onChanged(); }} />

            <div className="mt-6">
              <h3 className="text-sm font-semibold mb-2">Activity</h3>
              <div className="space-y-3">
                {(ticket.comments ?? []).length === 0 && (
                  <p className="text-[13px] text-[color:var(--text-muted)]">No comments yet.</p>
                )}
                {(ticket.comments ?? []).map((c, i) => (
                  <div key={i} className={`rounded-lg border p-3 ${c.internal ? 'border-amber-500/30 bg-amber-500/5' : 'border-[color:var(--border-subtle)]'}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-medium">{c.authorName ?? 'User'}</span>
                      <span className="text-[10px] text-[color:var(--text-muted)]">
                        {c.internal ? 'Internal · ' : 'Public · '}{new Date(c.createdAt).toLocaleString()}
                      </span>
                    </div>
                    <p className="text-[13px] mt-1 whitespace-pre-wrap">{c.body}</p>
                  </div>
                ))}
              </div>

              <div className="mt-4">
                {token && (
                  <div className="mb-2">
                    <TicketReplySuggest key={id} ticketId={id} token={token} onUse={(text) => { setInternal(false); setComment(text); }} />
                  </div>
                )}
                {savedReplies.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      const r = savedReplies.find((x) => x._id === e.target.value);
                      if (r) setComment((c) => (c ? `${c}\n\n${r.body}` : r.body));
                    }}
                    className="mb-2 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-xs"
                  >
                    <option value="">Insert saved reply…</option>
                    {savedReplies.map((r) => (
                      <option key={r._id} value={r._id}>{r.title}</option>
                    ))}
                  </select>
                )}
                <textarea
                  className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  rows={3}
                  placeholder="Add a reply…"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
                <div className="flex items-center justify-between mt-2">
                  <label className="flex items-center gap-1.5 text-[12px] text-[color:var(--text-muted)]">
                    <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />
                    Internal note
                  </label>
                  <button type="button" onClick={addComment} disabled={busy || !comment.trim()} className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50">
                    {busy ? 'Adding…' : 'Add comment'}
                  </button>
                </div>
              </div>
            </div>
            <RecordLinksPanel type="ticket" id={id} className="mt-6" />
          </>
        )}
      </div>
    </div>
  );
}

const TRIGGER_LABEL: Record<string, string> = { sla_response: 'first response SLA', sla_resolution: 'resolution SLA' };

/** Escalate by hand, raise a defect to a project, and the escalation history (AUT-45). */
function EscalationPanel({ ticket, levels, defect, startWithDefect, onDone }: {
  ticket: ServiceTicket;
  levels: SupportLevel[];
  /** What triage wrote for the defect form (AUT-112). */
  defect: { title: string; description: string } | null;
  startWithDefect: boolean;
  onDone: () => void;
}) {
  const { token } = useAuth();
  const [mode, setMode] = useState<'' | 'level' | 'defect'>(startWithDefect ? 'defect' : '');
  const [toLevel, setToLevel] = useState('');
  const [reason, setReason] = useState('');
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const ticketProject = ticket.projectId ? (typeof ticket.projectId === 'object' ? ticket.projectId._id : ticket.projectId) : '';
  const [projectId, setProjectId] = useState(ticketProject);
  const [issueKey, setIssueKey] = useState('');
  const [title, setTitle] = useState(defect?.title || ticket.subject);
  const [description, setDescription] = useState(defect?.description ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const closed = ticket.status === 'resolved' || ticket.status === 'closed';
  const current = Math.max(0, levels.findIndex((l) => l.key === ticket.supportLevel));
  const history = ticket.escalations ?? [];
  useLoad(token && mode === 'defect' ? token : null, async (active) => {
    const r = await projectsApi.listAllSummary(token!);
    if (active() && r.success && r.data) setProjects(r.data.data ?? []);
  });

  const open = (next: '' | 'level' | 'defect') => {
    setMode(next);
    setError('');
    setReason('');
    if (next === 'level') setToLevel(levels[current + 1]?.key ?? '');
    if (next === 'defect') {
      setProjectId(ticketProject);
      setTitle(defect?.title || ticket.subject);
      setDescription(defect?.description ?? '');
      setIssueKey('');
    }
  };

  const submit = async () => {
    if (!token) return;
    setBusy(true);
    setError('');
    const r =
      mode === 'level'
        ? await serviceApi.escalate(ticket._id, { toLevel: toLevel || undefined, reason }, token)
        : await serviceApi.escalateDefect(ticket._id, { projectId: projectId || undefined, issueKey: issueKey.trim() || undefined, title: title.trim() || undefined, description: description.trim() || undefined, reason: reason.trim() || undefined }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not escalate');
    setMode('');
    onDone();
  };

  if (!levels.length && !history.length && (closed || ticket.linkedIssueId)) return null;
  return (
    <div className="mt-6 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Escalation</h3>
        {!closed && (
          <div className="flex gap-3 text-xs">
            {levels.length > 0 && (
              <button type="button" onClick={() => open(mode === 'level' ? '' : 'level')} className="text-[color:var(--accent)]">
                Change level
              </button>
            )}
            {!ticket.linkedIssueId && (
              <button type="button" onClick={() => open(mode === 'defect' ? '' : 'defect')} className="text-rose-400">
                Raise defect to project
              </button>
            )}
          </div>
        )}
      </div>
      {levels.length === 0 && <p className="mt-1 text-[12px] text-[color:var(--text-muted)]">Support levels are not set up. They are configured in Service settings.</p>}

      {mode === 'level' && (
        <div className="mt-3 space-y-2 text-sm">
          <select value={toLevel} onChange={(e) => setToLevel(e.target.value)} className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" aria-label="Move to level">
            {levels.map((l, i) => (
              <option key={l.key} value={l.key} disabled={l.key === ticket.supportLevel}>
                {l.key} · {l.name}{i > current ? ' (escalate)' : i < current ? ' (hand back)' : ' (current)'}
              </option>
            ))}
          </select>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why? (required)" className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" />
        </div>
      )}
      {mode === 'defect' && (
        <div className="mt-3 space-y-2 text-sm">
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" aria-label="Project">
            <option value="">Choose project…</option>
            {projects.map((p) => (
              <option key={p._id} value={p._id}>{p.key} · {p.name}</option>
            ))}
            {ticketProject && !projects.some((p) => p._id === ticketProject) && <option value={ticketProject}>Ticket's project</option>}
          </select>
          <input value={issueKey} onChange={(e) => setIssueKey(e.target.value)} placeholder="Existing issue key (leave empty to create a Bug)" className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" />
          {!issueKey.trim() && (
            <>
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Bug title" aria-label="Bug title" className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" />
              <textarea rows={5} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What happens, and how to see it (empty: the text of the ticket)" aria-label="Bug description" className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" />
            </>
          )}
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What did you find? (optional)" className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2" />
        </div>
      )}
      {mode && (
        <div className="mt-2 flex items-center justify-end gap-3">
          {error && <span className="mr-auto text-xs text-rose-500">{error}</span>}
          <button type="button" onClick={() => setMode('')} className="text-xs text-[color:var(--text-muted)]">Cancel</button>
          <button
            type="button"
            onClick={submit}
            disabled={busy || (mode === 'level' && (!toLevel || !reason.trim())) || (mode === 'defect' && !projectId)}
            className="btn-primary px-3 py-1.5 rounded-lg text-xs disabled:opacity-50"
          >
            {busy ? 'Saving…' : mode === 'level' ? 'Move ticket' : issueKey.trim() ? 'Link issue' : 'Create bug'}
          </button>
        </div>
      )}

      {history.length > 0 && (
        <ol className="mt-3 space-y-2 border-l border-[color:var(--border-subtle)] pl-3">
          {[...history].reverse().map((e, i) => (
            <li key={i} className="text-[12px]">
              <p>
                {e.kind === 'defect' ? (
                  <span className="font-medium text-rose-400">Defect raised{e.issueKey ? ` as ${e.issueKey}` : ''}</span>
                ) : (
                  <span className="font-medium">
                    {e.fromLevel ?? '—'} → {e.toLevel}
                    {e.kind === 'auto' && <span className="ml-1 text-amber-400">automatic{e.trigger ? `, ${TRIGGER_LABEL[e.trigger]}` : ''}</span>}
                  </span>
                )}
                {e.toAssigneeId && typeof e.toAssigneeId === 'object' && e.toAssigneeId.name && <span className="text-[color:var(--text-muted)]"> · to {e.toAssigneeId.name}</span>}
              </p>
              {e.reason && <p className="text-[color:var(--text-muted)] whitespace-pre-wrap">{e.reason}</p>}
              <p className="text-[10px] text-[color:var(--text-muted)]">{e.byName ?? 'System'} · {new Date(e.at).toLocaleString()}</p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
