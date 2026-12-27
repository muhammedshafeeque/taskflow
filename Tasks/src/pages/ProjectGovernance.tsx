import { useCallback, useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import ReportSchedule from './project/ReportSchedule';
import { useLoad } from '../lib/useLoad';
import { useAuth } from '../contexts/useAuth';
import { AiWhy } from '../components/ai/AiSuggestion';
import { aiApi, api, type AiNote, type StatusReportSchedule } from '../lib/api';
import { CrudPage, type Row } from '../components/CrudPage';
import { fmtDate } from '../components/crudFormat';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput } from '../components/moduleKit';

const HEALTH_TONE = { green: 'green', amber: 'amber', red: 'red' } as const;
const score = (r: Row) => Number(r.probability ?? 0) * Number(r.impact ?? 0);

/** Risk register + client status reports for one project. */
export default function ProjectGovernance() {
  const { projectId } = useParams<{ projectId: string }>();
  const [params] = useSearchParams();
  // A reminder links straight to the draft it is about (AUT-103), a risk notice to the register (AUT-231).
  const tabFromLink = params.get('report') ? 'reports' : params.get('tab') === 'decisions' ? 'decisions' : 'risks';
  const [tab, setTab] = useState<'risks' | 'decisions' | 'reports'>(tabFromLink);
  // Opening another notice while the page is already open switches to the tab it names.
  const [linkedTab, setLinkedTab] = useState(tabFromLink);
  if (linkedTab !== tabFromLink) {
    setLinkedTab(tabFromLink);
    setTab(tabFromLink);
  }
  if (!projectId) return null;
  return (
    <div className="space-y-4">
      <div className="flex gap-1 border-b border-[color:var(--border-subtle)] px-4 sm:px-6 lg:px-8 pt-4">
        {(
          [
            ['risks', 'Risk register'],
            ['decisions', 'Decisions'],
            ['reports', 'Status reports'],
          ] as const
        ).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-2 text-sm -mb-px border-b-2 ${tab === k ? 'border-[color:var(--accent)] font-semibold' : 'border-transparent text-[color:var(--text-muted)]'}`}>
            {l}
          </button>
        ))}
      </div>
      {tab === 'risks' ? <Risks projectId={projectId} /> : tab === 'decisions' ? <Decisions projectId={projectId} /> : <Reports projectId={projectId} />}
    </div>
  );
}

function Risks({ projectId }: { projectId: string }) {
  const base = `/projects/${projectId}/governance/risks`;
  return (
    <CrudPage
      title="Risk register"
      subtitle="Probability × impact (1–5 each). Open risks feed the project's status report health."
      endpoint={base}
      createLabel="Add risk"
      columns={[
        { header: 'Risk', render: (r) => <div><div className="font-medium">{String(r.title)}</div><div className="text-[11px] text-[color:var(--text-muted)]">{String(r.category ?? '')}</div></div> },
        { header: 'Score', render: (r) => <StatusPill label={`${score(r)} (P${r.probability}·I${r.impact})`} tone={score(r) >= 15 ? 'red' : score(r) >= 8 ? 'amber' : 'green'} /> },
        { header: 'Status', render: (r) => <StatusPill label={String(r.status)} tone={r.status === 'closed' ? 'slate' : r.status === 'occurred' ? 'red' : 'blue'} /> },
        { header: 'Owner', render: (r) => String((r.ownerId as Row)?.name ?? '—') },
        { header: 'Mitigation', render: (r) => <span className="line-clamp-2 text-[color:var(--text-muted)]">{String(r.mitigation ?? '')}</span> },
        { header: 'Review', render: (r) => fmtDate(r.reviewDate) },
      ]}
      fields={[
        { key: 'title', label: 'Risk', required: true },
        { key: 'description', label: 'Description', type: 'textarea' },
        { key: 'category', label: 'Category', placeholder: 'e.g. scope, schedule, vendor, technical' },
        { key: 'probability', label: 'Probability (1–5)', type: 'number', defaultValue: 3 },
        { key: 'impact', label: 'Impact (1–5)', type: 'number', defaultValue: 3 },
        { key: 'status', label: 'Status', type: 'select', defaultValue: 'open', options: ['open', 'mitigating', 'closed', 'occurred'].map((v) => ({ value: v, label: v })) },
        { key: 'ownerId', label: 'Owner', type: 'select', optionsFrom: { endpoint: '/core/people' } },
        { key: 'mitigation', label: 'Mitigation plan', type: 'textarea' },
        { key: 'reviewDate', label: 'Next review', type: 'date' },
      ]}
    />
  );
}

/** What was decided, so nobody has to look for it in old notes (AUT-108). */
function Decisions({ projectId }: { projectId: string }) {
  return (
    <CrudPage
      title="Decisions"
      subtitle="What was decided on this project, when and by whom. Meeting notes can add to this list."
      endpoint={`/projects/${projectId}/governance/decisions`}
      createLabel="Add decision"
      columns={[
        { header: 'Decision', render: (r) => <div><div className="font-medium">{String(r.title)}</div><div className="text-[12px] text-[color:var(--text-muted)] whitespace-pre-wrap">{String(r.detail ?? '')}</div></div> },
        { header: 'Date', render: (r) => fmtDate(r.decidedOn) },
        { header: 'Decided by', render: (r) => String(r.decidedBy || '—') },
        { header: 'Where', render: (r) => String(r.source || '—') },
      ]}
      fields={[
        { key: 'title', label: 'What was decided', required: true },
        { key: 'detail', label: 'Detail', type: 'textarea' },
        { key: 'decidedOn', label: 'Date', type: 'date' },
        { key: 'decidedBy', label: 'Decided by' },
        { key: 'source', label: 'Where', placeholder: 'e.g. sprint review, client call' },
      ]}
    />
  );
}

function Reports({ projectId }: { projectId: string }) {
  const { token } = useAuth();
  const base = `/projects/${projectId}/governance/status-reports`;
  const [rows, setRows] = useState<Row[]>([]);
  const [edit, setEdit] = useState<Row | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [params] = useSearchParams();
  const [opened, setOpened] = useState<string | null>(null);
  const wanted = params.get('report');
  const [schedule, setSchedule] = useState<StatusReportSchedule | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [notice, setNotice] = useState('');
  useLoad(token ? `${token}|${base}` : null, async (active) => {
    const r = await api.get<StatusReportSchedule>(`${base}/schedule`, token!);
    if (active() && r.success) setSchedule(r.data ?? null);
  });
  const open = (r: Row) => setEdit({ ...r, periodStart: String(r.periodStart).slice(0, 10), periodEnd: String(r.periodEnd).slice(0, 10), emailCustomer: Boolean(schedule?.emailCustomer) && !r.publishedAt });
  const linked = wanted ? rows.find((r) => String(r._id) === wanted) : undefined;
  if (linked && schedule && opened !== wanted) {
    // Open the linked report once, so closing it stays closed.
    setOpened(wanted);
    open(linked);
  }
  const load = useCallback(() => {
    if (!token) return;
    api.get<Row[]>(base, token).then((r) => setRows(Array.isArray(r.data) ? r.data : []));
  }, [token, base]);
  useEffect(load, [load]);

  const draft = async () => {
    if (!token) return;
    setDrafting(true);
    const r = await api.post<Row>(`${base}/draft`, {}, token);
    setDrafting(false);
    if (!r.success || !r.data) return alert(r.message);
    const d = r.data;
    setEdit({
      title: `Status · ${fmtDate(d.periodEnd)}`,
      periodStart: String(d.periodStart).slice(0, 10),
      periodEnd: String(d.periodEnd).slice(0, 10),
      health: d.health,
      summary: d.summary ?? '',
      accomplishments: d.accomplishments ?? '',
      nextSteps: '',
      risksAndIssues: d.risksAndIssues ?? '',
      metrics: d.metrics,
      ai: d.ai ?? null,
      aiSummary: d.summary ?? '',
      shareWithCustomer: schedule?.shareWithCustomer ?? true,
      emailCustomer: Boolean(schedule?.emailCustomer),
    });
  };
  const save = async (publish: boolean) => {
    if (!token || !edit) return;
    const { ai, aiSummary, ...report } = edit;
    const body: Row = { ...report, publish, emailCustomer: Boolean(edit.emailCustomer) && (publish || Boolean(edit.publishedAt)) };
    const r = edit._id ? await api.patch<Row>(`${base}/${edit._id}`, body, token) : await api.post<Row>(base, body, token);
    if (!r.success) return alert(r.message);
    if (ai) void aiApi.outcome((ai as AiNote).id, report.summary === aiSummary ? 'accepted' : 'edited', token);
    const emailed = Number(r.data?.emailed ?? 0);
    setNotice(body.emailCustomer && body.shareWithCustomer ? (emailed ? `Saved. Emailed ${emailed} portal user${emailed === 1 ? '' : 's'}.` : 'Saved. Nobody was emailed: the customer has no active portal users on this project.') : '');
    setEdit(null);
    load();
  };
  const m = (edit?.metrics as Row) ?? {};
  return (
    <SectionPage
      title="Status reports"
      subtitle="Weekly / periodic client updates. Metrics are captured automatically; published reports marked as shared appear in the client portal."
      toolbar={
        <>
          <GhostButton disabled={!schedule} onClick={() => setScheduling(true)}>Schedule</GhostButton>
          <PrimaryButton disabled={drafting} onClick={draft}>{drafting ? 'Preparing…' : 'New report'}</PrimaryButton>
        </>
      }
    >
      {notice && <p role="status" className="text-sm text-emerald-600">{notice}</p>}
      {schedule?.nextDue && <p className="text-xs text-[color:var(--text-muted)]">Next draft: {schedule.nextDue}</p>}
      {scheduling && schedule && (
        <ReportSchedule
          projectId={projectId}
          value={schedule}
          onClose={() => setScheduling(false)}
          onSaved={(s) => {
            setSchedule(s);
            setScheduling(false);
          }}
        />
      )}
      <div className="space-y-3">
        {rows.map((r) => (
          <div key={String(r._id)} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">{String(r.title)}</span>
              {r.kind === 'recap' ? <StatusPill label="meeting recap" tone="slate" /> : <StatusPill label={String(r.health)} tone={HEALTH_TONE[String(r.health) as 'green'] ?? 'slate'} />}
              {r.publishedAt ? <StatusPill label={r.shareWithCustomer ? 'published · client' : 'published · internal'} tone="blue" /> : <StatusPill label={r.scheduledFor ? 'draft · scheduled' : 'draft'} tone="amber" />}
              <span className="ml-auto text-[11px] text-[color:var(--text-muted)]">
                {fmtDate(r.periodStart)} – {fmtDate(r.periodEnd)}
              </span>
              <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => open(r)}>
                Open
              </button>
            </div>
            {r.summary ? <p className="mt-2 text-sm text-[color:var(--text-muted)] line-clamp-3 whitespace-pre-wrap">{String(r.summary)}</p> : null}
          </div>
        ))}
        {rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No reports yet.</p>}
      </div>
      {edit && (
        <Modal
          wide
          title={edit._id ? String(edit.title) : 'New status report'}
          onClose={() => setEdit(null)}
          footer={
            <>
              <GhostButton onClick={() => setEdit(null)}>Cancel</GhostButton>
              <GhostButton onClick={() => save(false)}>Save draft</GhostButton>
              <PrimaryButton onClick={() => save(true)}>{edit.publishedAt ? 'Save' : 'Publish'}</PrimaryButton>
            </>
          }
        >
          <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            {[
              ['Completed', m.completed],
              ['Created', m.created],
              ['Open', m.open],
              ['Overdue', m.overdue],
              ['Open risks', m.openRisks],
              ['Sprint', m.activeSprint ? `${m.activeSprint} · ${m.sprintProgress ?? 0}%` : '—'],
            ].map(([k, v]) => (
              <div key={String(k)} className="rounded-lg border border-[color:var(--border-subtle)] px-2 py-1.5">
                <div className="text-[color:var(--text-muted)]">{String(k)}</div>
                <div className="font-semibold">{String(v ?? '—')}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-[1fr_8rem] gap-3">
            <Field label="Title">
              <TextInput value={String(edit.title ?? '')} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
            </Field>
            <Field label="Health">
              <Select value={String(edit.health)} onChange={(e) => setEdit({ ...edit, health: e.target.value })}>
                <option value="green">Green</option>
                <option value="amber">Amber</option>
                <option value="red">Red</option>
              </Select>
            </Field>
          </div>
          {!edit._id && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Period start">
                <TextInput type="date" value={String(edit.periodStart)} onChange={(e) => setEdit({ ...edit, periodStart: e.target.value })} />
              </Field>
              <Field label="Period end">
                <TextInput type="date" value={String(edit.periodEnd)} onChange={(e) => setEdit({ ...edit, periodEnd: e.target.value })} />
              </Field>
            </div>
          )}
          {edit.ai ? <AiWhy ai={edit.ai as AiNote} label="✨ The summary was written by AI. Check it before you publish." /> : null}
          {(
            [
              ['summary', 'Summary'],
              ['accomplishments', 'Accomplishments'],
              ['nextSteps', 'Next steps'],
              ['risksAndIssues', 'Risks & issues'],
            ] as const
          ).map(([k, l]) => (
            <Field key={k} label={l}>
              <TextArea rows={k === 'summary' ? 4 : 3} value={String(edit[k] ?? '')} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />
            </Field>
          ))}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={Boolean(edit.shareWithCustomer)} onChange={(e) => setEdit({ ...edit, shareWithCustomer: e.target.checked })} /> Share with the client in the customer portal
          </label>
          {Boolean(edit.shareWithCustomer) && schedule?.customerOrgs === 0 && (
            <p className="text-xs text-amber-600">No customer is linked to this project yet, so nobody outside the company will see this report.</p>
          )}
          {Boolean(edit.shareWithCustomer) && !edit.customerEmailedAt && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={Boolean(edit.emailCustomer)} onChange={(e) => setEdit({ ...edit, emailCustomer: e.target.checked })} /> Email the customer's portal users when it is published
            </label>
          )}
        </Modal>
      )}
    </SectionPage>
  );
}

/** Customer portal: published reports for the customer's projects. */
export function PortalStatusReports() {
  const { token } = useAuth();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!token) return;
    api.get<Row[]>('/customer/status-reports', token).then((r) => (r.success ? setRows(r.data ?? []) : setError(r.message ?? 'Failed')));
  }, [token]);
  return (
    <div className="p-4 md:p-8 max-w-3xl space-y-4">
      <h1 className="text-xl font-semibold">Project status reports</h1>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {rows.length === 0 && !error && <p className="text-sm text-[color:var(--text-muted)]">No reports have been shared yet.</p>}
      {rows.map((r) => (
        <article key={String(r._id)} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
          <header className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{String(r.title)}</span>
            {r.kind !== 'recap' && <StatusPill label={String(r.health)} tone={HEALTH_TONE[String(r.health) as 'green'] ?? 'slate'} />}
            <span className="ml-auto text-[11px] text-[color:var(--text-muted)]">
              {String((r.project as Row)?.name ?? '')} · {fmtDate(r.periodStart)} – {fmtDate(r.periodEnd)}
            </span>
          </header>
          {(
            [
              ['summary', 'Summary'],
              ['accomplishments', 'Accomplishments'],
              ['nextSteps', 'Next steps'],
              ['risksAndIssues', 'Risks & issues'],
            ] as const
          )
            .filter(([k]) => String(r[k] ?? '').trim())
            .map(([k, l]) => (
              <section key={k}>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">{l}</h3>
                <p className="text-sm whitespace-pre-wrap">{String(r[k])}</p>
              </section>
            ))}
        </article>
      ))}
    </div>
  );
}
