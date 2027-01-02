import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { downloadProtectedFile, api } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { GhostButton, Modal, PrimaryButton, SectionPage, StatusPill, TextInput } from '../../components/moduleKit';
import { money } from '../../components/moduleFormat';
import { type Row } from '../../components/CrudPage';
import { fmtDate } from '../../components/crudFormat';
import { MyCompOff, TeamCompOff } from '../hrms/CompOffClaims';
import { MyShiftCard } from '../hrms/ShiftsRoster';
import { MyOvertimeCard, TeamOvertime } from '../hrms/OvertimeClaims';
import { ResignTab, TeamResignations } from './ResignTab';
import { PurchaseRequestsTab } from './PurchaseRequestsTab';
import { MyClockCard } from '../hrms/PunchClock';
import type { HrmsCompOffClaim, HrmsOvertime, ProbationAction, ProbationRow, TrainingGaps } from '../../lib/api';
import { ProbationActionModal, ProbationTable } from '../hrms/Probation';
import { MyDocumentsCard } from '../hrms/EmployeeDocuments';
import { MandatoryGapsTable, MyTrainingCard } from '../hrms/Training';
import { MyCasesCard, TeamCasesCard } from '../hrms/Cases';
import { MySurveysCard } from '../hrms/Surveys';
import { ExpenseClaimModal, LeaveRequestModal } from './MeForms';
import { HrAssistant } from './HrAssistant';
import { MyLoansCard } from '../hrms/Loans';
import { MySettlementCard } from '../hrms/Settlements';
import { MyAttendanceRequestsCard, TeamAttendanceRequests } from '../hrms/AttendanceRequests';
import { MyDetailsCard } from '../hrms/MyDetails';
import { MyLettersCard } from '../hrms/Letters';
import { MyTaxCard } from '../hrms/TaxPlanning';
import { MyDevicesCard } from './MyDevices';
import type { AttendanceRequest } from '../../lib/api';

/**
 * Employee self-service. Every tab is gated by a `taskflow.self.*` permission,
 * so admins decide (per role) what employees can do themselves.
 */
const P = {
  profile: 'taskflow.self.profile.read',
  leave: 'taskflow.self.leave.apply',
  attendance: 'taskflow.self.attendance.mark',
  payslip: 'taskflow.self.payslip.read',
  expense: 'taskflow.self.expense.claim',
  asset: 'taskflow.self.asset.read',
  directory: 'taskflow.self.directory.read',
};

const TABS = [
  { id: 'profile', label: 'My profile', perm: P.profile },
  { id: 'leave', label: 'Leave', perm: P.leave },
  { id: 'attendance', label: 'Attendance', perm: P.attendance },
  { id: 'payslips', label: 'Payslips', perm: P.payslip },
  { id: 'expenses', label: 'Expense claims', perm: P.expense },
  { id: 'assets', label: 'My assets', perm: P.asset },
  { id: 'directory', label: 'Directory', perm: P.directory },
] as const;

const tone = (s: string): 'green' | 'amber' | 'red' | 'blue' | 'slate' =>
  ({ approved: 'green', paid: 'green', present: 'green', pending: 'amber', submitted: 'amber', rejected: 'red', cancelled: 'slate', remote: 'blue', half_day: 'amber' } as const)[s as 'approved'] ?? 'slate';

function useGet<T>(path: string | null) {
  const { token } = useAuth();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (!token || !path) return;
    api.get<T>(path, token).then((r) => (r.success ? (setData(r.data ?? null), setError('')) : setError(r.message ?? 'Failed')));
  }, [token, path]);
  useEffect(load, [load]);
  return { data, error, reload: load };
}

function Card({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      {title && <h2 className="text-sm font-semibold">{title}</h2>}
      {children}
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
            {head.map((h) => (
              <th key={h} className="px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={head.length} className="px-3 py-5 text-center text-[color:var(--text-muted)]">
                Nothing yet.
              </td>
            </tr>
          )}
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-[color:var(--border-subtle)] last:border-0">
              {r.map((c, j) => (
                <td key={j} className="px-3 py-2">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NoEmployee({ error }: { error: string }) {
  return <Card><p className="text-sm text-[color:var(--text-muted)]">{error || 'Your account is not linked to an employee record yet — ask HR to link it.'}</p></Card>;
}

function ProfileTab() {
  const { data, error } = useGet<Row>('/me/hr/profile');
  if (!data) return <NoEmployee error={error} />;
  const rows: [string, unknown][] = [
    ['Name', data.name],
    ['Employee code', data.employeeCode],
    ['Email', data.email],
    ['Phone', data.phone],
    ['Department', data.department],
    ['Designation', (data.designationId as Row)?.name ?? data.designation],
    ['Manager', (data.managerId as Row)?.name],
    ['Joined', fmtDate(data.joinedDate)],
    ['Status', data.status],
  ];
  return (
    <div className="space-y-4">
    <Card title="My employee record">
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3 border-b border-[color:var(--border-subtle)] py-1.5">
            <dt className="text-[color:var(--text-muted)]">{k}</dt>
            <dd className="font-medium text-right">{v ? String(v) : '—'}</dd>
          </div>
        ))}
      </dl>
    </Card>
    <MyDetailsCard />
    <MyLettersCard />
    </div>
  );
}

function LeaveTab() {
  const { token } = useAuth();
  const balances = useGet<Row[]>('/me/hr/leave/balances');
  const leaves = useGet<Row[]>('/me/hr/leave');
  const [form, setForm] = useState<Row | null>(null);
  if (balances.error && !balances.data) return <NoEmployee error={balances.error} />;

  const sent = () => {
    setForm(null);
    leaves.reload();
    balances.reload();
  };
  const cancel = async (id: string) => {
    if (!token || !confirm('Cancel this leave request?')) return;
    const r = await api.post(`/me/hr/leave/${id}/cancel`, {}, token);
    if (!r.success) alert(r.message);
    leaves.reload();
    balances.reload();
  };
  return (
    <div className="space-y-4">
      <div className="grid gap-3 grid-cols-2 md:grid-cols-4">
        {(balances.data ?? []).map((b) => (
          <div key={String(b.leaveTypeId)} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4">
            <div className="flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
              <span className="h-2 w-2 rounded-full" style={{ background: String(b.color || 'var(--accent)') }} />
              {String(b.name)}
            </div>
            <div className="mt-1 text-2xl font-bold tabular-nums">{b.available === null ? '∞' : String(b.available)}</div>
            <div className="text-[11px] text-[color:var(--text-muted)]">
              {b.compOff
                ? `Comp-off · ${b.used} used${Number(b.expired) ? ` · ${b.expired} expired` : ''}${b.nextExpiry ? ` · ${(b.nextExpiry as Row).days} expire ${fmtDate((b.nextExpiry as Row).date)}` : ''}`
                : b.paid ? `${b.allocated} allocated · ${b.used} used${Number(b.carriedForward) ? ` · ${b.carriedForward} carried` : ''}` : `Unpaid · ${b.used} used`}
            </div>
          </div>
        ))}
        {balances.data?.length === 0 && <p className="text-sm text-[color:var(--text-muted)] col-span-4">HR hasn't configured leave types yet.</p>}
      </div>
      <Card>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">My requests</h2>
          <PrimaryButton onClick={() => setForm({ leaveTypeId: '', startDate: '', endDate: '', halfDay: false, reason: '' })}>Apply for leave</PrimaryButton>
        </div>
        <Table
          head={['Type', 'From', 'To', 'Days', 'Status', '']}
          rows={(leaves.data ?? []).map((l) => [
            String((l.leaveTypeId as Row)?.name ?? l.type ?? '—'),
            fmtDate(l.startDate),
            fmtDate(l.endDate),
            String(l.days ?? ''),
            <StatusPill key="s" label={String(l.status)} tone={tone(String(l.status))} />,
            l.status === 'pending' || (l.status === 'approved' && new Date(String(l.startDate)) > new Date()) ? (
              <button key="c" className="text-xs text-rose-500 hover:underline" onClick={() => cancel(String(l._id))}>
                Cancel
              </button>
            ) : null,
          ])}
        />
      </Card>
      {(balances.data ?? []).some((b) => b.compOff) && <MyCompOff onChange={balances.reload} />}
      {form && <LeaveRequestModal initial={form} onClose={() => setForm(null)} onSent={sent} />}
    </div>
  );
}

function AttendanceTab() {
  const { token } = useAuth();
  const list = useGet<Row[]>('/me/hr/attendance');
  // A past day to correct, from its row (AUT-183).
  const [correct, setCorrect] = useState<string | null>(null);
  if (list.error && !list.data) return <NoEmployee error={list.error} />;
  const mark = async (status: string) => {
    if (!token) return;
    const r = await api.post('/me/hr/attendance', { status, date: today }, token);
    if (!r.success) alert(r.message);
    list.reload();
  };
  // Your own date, not the server's: someone in India marking at 2 am is on today, not yesterday.
  const today = new Date().toLocaleDateString('en-CA');
  const todays = (list.data ?? []).find((a) => String(a.date).slice(0, 10) === today);
  return (
    <div className="space-y-4">
      <MyClockCard onChange={list.reload} />
      <Card title="Today">
        <div className="flex flex-wrap items-center gap-2">
          {todays ? <StatusPill label={String(todays.status)} tone={tone(String(todays.status))} /> : <span className="text-sm text-[color:var(--text-muted)]">Not marked</span>}
          <PrimaryButton onClick={() => mark('present')}>In office</PrimaryButton>
          <GhostButton onClick={() => mark('remote')}>Remote</GhostButton>
          <GhostButton onClick={() => mark('half_day')}>Half day</GhostButton>
        </div>
      </Card>
      <Card title="Recent">
        <Table
          head={['Date', 'Status', 'Hours', 'Overtime', '']}
          rows={(list.data ?? []).map((a) => [
            fmtDate(a.date),
            <StatusPill key="s" label={String(a.status)} tone={tone(String(a.status))} />,
            String(a.hoursWorked ?? ''),
            Number(a.overtimeMinutes) > 0 ? `${Math.round((Number(a.overtimeMinutes) / 60) * 100) / 100}h` : '—',
            // Late, early, missing punches or an absence on a past day: offer a correction right there.
            String(a.date).slice(0, 10) < today && (a.status === 'absent' || ((a.punchFlags as string[] | undefined)?.length ?? 0) > 0) ? (
              <button key="c" type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setCorrect(String(a.date).slice(0, 10))}>
                Request correction
              </button>
            ) : (
              ''
            ),
          ])}
        />
      </Card>
      <MyAttendanceRequestsCard key={correct ?? 'none'} askFor={correct} />
      <MyOvertimeCard />
    </div>
  );
}

/** AUT-189: pay for a financial year (April to March), with a PDF to download. */
function YearSummaryCard() {
  const { token } = useAuth();
  const now = new Date();
  const [fy, setFy] = useState(now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1);
  const data = useGet<{ financialYear: string; months: Array<{ period: string; gross: number; deductions: number; net: number; currency: string }>; totals: { gross: number; deductions: number; net: number; currency: string | null } }>(`/me/hr/payslips/summary?fy=${fy}`);
  const cur = data.data?.totals.currency ?? 'USD';
  return (
    <Card title={`Pay summary ${data.data?.financialYear ?? ''}`}>
      <div className="flex items-center gap-3 mb-2 text-xs">
        <button className="text-[color:var(--accent)]" onClick={() => setFy(fy - 1)}>Earlier year</button>
        <button className="text-[color:var(--accent)]" onClick={() => setFy(fy + 1)}>Later year</button>
        <button className="text-[color:var(--accent)]" onClick={() => token && void downloadProtectedFile(`/me/hr/payslips/summary?fy=${fy}&format=pdf`, token, `Pay-summary-${fy}.pdf`)}>Download PDF</button>
      </div>
      <Table
        head={['Month', 'Gross', 'Deductions', 'Net']}
        rows={[
          ...(data.data?.months ?? []).map((m) => [m.period, money(m.gross, m.currency), money(m.deductions, m.currency), money(m.net, m.currency)]),
          ...(data.data?.months.length ? [['Total', money(data.data.totals.gross, cur), money(data.data.totals.deductions, cur), money(data.data.totals.net, cur)]] : []),
        ]}
      />
    </Card>
  );
}

function PayslipsTab() {
  const { token } = useAuth();
  const list = useGet<Row[]>('/me/hr/payslips');
  if (list.error && !list.data) return <NoEmployee error={list.error} />;
  const open = async (runId: string) => {
    if (!token) return;
    const r = await api.get<{ html: string }>(`/me/hr/payslips/${runId}`, token);
    if (!r.success || !r.data) return alert(r.message);
    const w = window.open('', '_blank');
    if (w) {
      w.document.write(r.data.html);
      w.document.close();
    }
  };
  return (
    <div className="space-y-4">
    <Card title="Payslips">
      <Table
        head={['Period', 'Gross', 'Net', 'Status', '']}
        rows={(list.data ?? []).map((p) => [
          String(p.period),
          money(Number(p.gross), String(p.currency || 'USD')),
          money(Number(p.net), String(p.currency || 'USD')),
          <StatusPill key="s" label={String(p.status)} tone={tone(String(p.status))} />,
          <span key="o" className="flex gap-3">
            <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => open(String(p.runId))}>
              View
            </button>
            <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => token && void downloadProtectedFile(`/me/hr/payslips/${p.runId}/pdf`, token, `Payslip-${p.period}.pdf`)}>
              Download PDF
            </button>
          </span>,
        ])}
      />
    </Card>
    <YearSummaryCard />
    <MyTaxCard />
    <MySettlementCard />
    <MyLoansCard />
    </div>
  );
}

function ExpensesTab() {
  const list = useGet<Row[]>('/me/hr/expenses');
  const cats = useGet<string[]>('/me/hr/expense-categories');
  const categories = (cats.data ?? []).filter(Boolean);
  const [form, setForm] = useState<Row | null>(null);
  const sent = () => {
    setForm(null);
    list.reload();
  };
  return (
    <Card>
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">My claims</h2>
        <PrimaryButton onClick={() => setForm({ description: '', category: categories[0] ?? '', amount: '', currency: '', expenseDate: new Date().toISOString().slice(0, 10), receiptUrls: [] })}>New claim</PrimaryButton>
      </div>
      <Table
        head={['Date', 'Description', 'Category', 'Amount', 'Status', 'Receipts']}
        rows={(list.data ?? []).map((e) => [
          fmtDate(e.expenseDate),
          String(e.description),
          String(e.category ?? '—'),
          money(Number(e.amount), String(e.currency || 'USD')),
          <StatusPill key="s" label={String(e.status)} tone={tone(String(e.status))} />,
          ((e.receiptUrls as string[]) ?? []).map((u, i) => (
            <a key={u} href={u} target="_blank" rel="noreferrer" className="text-xs text-[color:var(--accent)] hover:underline mr-2">
              #{i + 1}
            </a>
          )),
        ])}
      />
      {form && <ExpenseClaimModal initial={form} onClose={() => setForm(null)} onSent={sent} />}
    </Card>
  );
}

function AssetsTab() {
  // The server sends the devices and the licence seats held (it never sent a plain list).
  const list = useGet<{ assets: Row[]; licenses: Row[] }>('/me/hr/assets');
  return (
    <>
      <MyDevicesCard />
      <Card title="Assets assigned to me">
        <Table head={['Asset', 'Tag', 'Type', 'Since']} rows={(list.data?.assets ?? []).map((a) => [String(a.name ?? '—'), String(a.assetTag ?? a.serialNumber ?? '—'), String(a.category ?? '—'), fmtDate(a.assignedAt ?? a.updatedAt)])} />
      </Card>
      <Card title="My licences">
        <Table head={['Licence', 'Vendor', 'Since', 'Renews']} rows={(list.data?.licenses ?? []).map((l) => [String(l.name ?? '—'), String(l.vendor ?? '—'), fmtDate(l.assignedAt), fmtDate(l.renewalDate)])} />
      </Card>
    </>
  );
}

function DirectoryTab() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const list = useGet<Row[]>(`/me/hr/directory?q=${encodeURIComponent(query)}`);
  return (
    <Card>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(q);
        }}
      >
        <TextInput placeholder="Search name, department, designation…" value={q} onChange={(e) => setQ(e.target.value)} />
        <GhostButton type="submit">Search</GhostButton>
      </form>
      <Table
        head={['Name', 'Designation', 'Department', 'Email', 'Phone']}
        rows={(list.data ?? []).map((p) => [String(p.name), String((p.designationId as Row)?.name ?? p.designation ?? '—'), String(p.department ?? '—'), String(p.email ?? '—'), String(p.phone ?? '—')])}
      />
    </Card>
  );
}

type MyChecklist = { _id: string; name: string; tasks: Array<{ _id: string; title: string; description?: string; dueDate?: string; done: boolean; assigneeId?: { _id: string } | null }> };

/** On/offboarding tasks given to me (AUT-89), mine only: the rest of the checklist is for HR and others. */
function ChecklistsTab({ list, userId, reload }: { list: MyChecklist[]; userId: string; reload: () => void }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const toggle = async (checklistId: string, taskId: string, done: boolean) => {
    if (!token) return;
    setBusy(taskId);
    const r = await api.patch(`/hrms/checklists/${checklistId}/tasks/${taskId}`, { done }, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not update the task'));
    reload();
  };
  return (
    <>
      {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
      {list.map((c) => (
        <Card key={c._id} title={c.name}>
          <ul className="space-y-2">
            {c.tasks
              .filter((t) => t.assigneeId?._id === userId)
              .map((t) => (
                <li key={t._id}>
                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" className="mt-1" checked={t.done} disabled={busy === t._id} onChange={() => toggle(c._id, t._id, !t.done)} />
                    <span>
                      <span className={t.done ? 'line-through text-[color:var(--text-muted)]' : ''}>{t.title}</span>
                      {t.dueDate && <span className="ml-2 text-[11px] text-[color:var(--text-muted)]">due {fmtDate(t.dueDate)}</span>}
                      {t.description && <span className="block text-xs text-[color:var(--text-muted)]">{t.description}</span>}
                    </span>
                  </label>
                </li>
              ))}
          </ul>
        </Card>
      ))}
    </>
  );
}

type Team = { people: Row[]; leave: Row[]; compOff?: HrmsCompOffClaim[]; overtime?: HrmsOvertime[]; probation?: ProbationRow[]; training?: TrainingGaps; attendanceRequests?: AttendanceRequest[] };

/** People who report to me and are on probation (AUT-61): confirm, extend or end it. */
function TeamProbation({ rows, reload }: { rows: ProbationRow[]; reload: () => void }) {
  const [acting, setActing] = useState<{ row: ProbationRow; action: ProbationAction } | null>(null);
  const [message, setMessage] = useState('');
  return (
    <Card title="Probation">
      {message && <p className="text-xs text-emerald-600">{message}</p>}
      <ProbationTable rows={rows} canConfirm canEnd onAct={(row, action) => setActing({ row, action })} />
      {acting && (
        <ProbationActionModal
          row={acting.row}
          action={acting.action}
          asManager
          onClose={() => setActing(null)}
          onDone={(m) => {
            setActing(null);
            setMessage(m);
            reload();
          }}
        />
      )}
    </Card>
  );
}

/** Leave of the people who report to me. */
function TeamTab({ team, reload }: { team: Team; reload: () => void }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const decide = async (id: string, status: 'approved' | 'rejected') => {
    if (!token) return;
    setBusy(id);
    const r = await api.patch(`/me/hr/team/leave/${id}/decision`, { status }, token);
    setBusy('');
    setError(r.success ? '' : (r.message ?? 'Could not save the decision'));
    reload();
  };
  const name = (v: unknown) => String((v as Row | null)?.name ?? '—');
  return (
    <div className="space-y-4">
      {(team.probation?.length ?? 0) > 0 && <TeamProbation rows={team.probation!} reload={reload} />}
      <TeamAttendanceRequests list={team.attendanceRequests ?? []} reload={reload} />
      {(team.training?.rows.length ?? 0) > 0 && (
        <Card title="Missing mandatory training">
          <MandatoryGapsTable gaps={team.training!} />
        </Card>
      )}
      <TeamCasesCard />
      <Card title="Leave requests">
        {error && (
          <p role="alert" className="text-xs text-rose-500">
            {error}
          </p>
        )}
        {team.leave.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No leave requests.</p>}
        {team.leave.length > 0 && (
          <Table
            head={['Name', 'Type', 'Dates', 'Days', 'Reason', 'Status', '']}
            rows={team.leave.map((l) => [
              name(l.employeeId),
              l.leaveTypeId ? name(l.leaveTypeId) : String(l.type ?? '').replace('_', ' '),
              `${fmtDate(l.startDate)} – ${fmtDate(l.endDate)}`,
              String(l.days),
              String(l.reason ?? ''),
              <StatusPill key="s" label={String(l.status)} tone={tone(String(l.status))} />,
              l.status === 'pending' ? (
                <span key="a" className="whitespace-nowrap">
                  <button disabled={busy === l._id} onClick={() => decide(String(l._id), 'approved')} className="text-emerald-600 hover:underline text-xs mr-3">
                    Approve
                  </button>
                  <button disabled={busy === l._id} onClick={() => decide(String(l._id), 'rejected')} className="text-rose-500 hover:underline text-xs">
                    Reject
                  </button>
                </span>
              ) : (
                ''
              ),
            ])}
          />
        )}
      </Card>
      <TeamCompOff claims={team.compOff ?? []} reload={reload} />
      <TeamOvertime list={team.overtime ?? []} reload={reload} />
      <Card title="People who report to me">
        <Table
          head={['Name', 'Designation', 'Department', 'Email', 'Phone']}
          rows={team.people.map((p) => [String(p.name), String(p.designation ?? '—'), String(p.department ?? '—'), String(p.email ?? '—'), String(p.phone ?? '—')])}
        />
      </Card>
    </div>
  );
}

type MyPolicy = { documentId: string; title: string; summary?: string; version: number; status: 'pending' | 'new_version' | 'accepted'; acceptedAt: string | null };

/** Policies HR asked me to read and accept (AUT-36). */
function PoliciesTab({ list, reload, openId }: { list: MyPolicy[]; reload: () => void; openId: string | null }) {
  const { token } = useAuth();
  const [open, setOpenId] = useState<string | null>(openId);
  const [doc, setDoc] = useState<(MyPolicy & { content: string; fileUrl: string | null }) | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const setOpen = (id: string | null) => {
    setDoc(null);
    setError('');
    setOpenId(id);
  };
  useEffect(() => {
    if (!token || !open) return;
    void api.get<MyPolicy & { content: string; fileUrl: string | null }>(`/me/hr/policies/${open}`, token).then((r) => (r.success && r.data ? setDoc(r.data) : setError(r.message ?? 'Could not open the policy')));
  }, [token, open]);
  const accept = async () => {
    if (!token || !doc) return;
    setBusy(true);
    const r = await api.post<MyPolicy>(`/me/hr/policies/${doc.documentId}/accept`, { version: doc.version }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not accept');
    setOpen(null);
    reload();
  };
  const label = { pending: 'To accept', new_version: 'New version to accept', accepted: 'Accepted' } as const;
  return (
    <Card title="Policies">
      {list.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No policies have been assigned to you.</p>
      ) : (
        <Table
          head={['Policy', 'Version', 'Status', '']}
          rows={list.map((p) => [
            <span key="t" className="font-medium">{p.title}</span>,
            `v${p.version}`,
            <StatusPill key="s" label={p.status === 'accepted' && p.acceptedAt ? `${label[p.status]} ${fmtDate(p.acceptedAt)}` : label[p.status]} tone={p.status === 'accepted' ? 'green' : 'amber'} />,
            <GhostButton key="o" onClick={() => setOpen(p.documentId)}>{p.status === 'accepted' ? 'Read' : 'Read and accept'}</GhostButton>,
          ])}
        />
      )}
      {open && (
        <Modal
          title={doc?.title ?? 'Policy'}
          onClose={() => setOpen(null)}
          wide
          footer={
            <>
              <GhostButton onClick={() => setOpen(null)}>Close</GhostButton>
              {doc && doc.status !== 'accepted' && <PrimaryButton onClick={accept} disabled={busy}>I have read and accept version {doc.version}</PrimaryButton>}
            </>
          }
        >
          {error && <p className="text-sm text-red-500" role="alert">{error}</p>}
          {doc && (
            <div className="space-y-3">
              {doc.status === 'new_version' && <p className="text-sm text-amber-500">This policy has changed since you accepted it. Please read version {doc.version}.</p>}
              {doc.summary && <p className="text-sm text-[color:var(--text-muted)]">{doc.summary}</p>}
              <div className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-4 text-sm">{doc.content || 'No text.'}</div>
              {doc.fileUrl && <a className="text-sm text-[color:var(--accent)] hover:underline" href={doc.fileUrl} target="_blank" rel="noreferrer">Open the attached file</a>}
            </div>
          )}
        </Modal>
      )}
    </Card>
  );
}

type MyHoliday = { id: string; date: string; name: string; optional: boolean; toBeConfirmed: boolean; location: string | null };

/** The day of a holiday, with its weekday, in the reader's own format. */
function holidayDate(date: string) {
  const d = new Date(`${date}T00:00:00`);
  return Number.isNaN(+d) ? date : d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

/** Company holidays for the year ahead, company-wide and for your location (AUT-401). */
export function MyHolidaysCard() {
  const { data, error } = useGet<MyHoliday[]>('/me/hr/holidays');
  if (error) return <Card title="Holidays"><p className="text-sm text-[color:var(--text-muted)]">{error}</p></Card>;
  if (!data) return <Card title="Holidays"><p className="text-sm text-[color:var(--text-muted)]">Loading holidays…</p></Card>;
  return (
    <Card title="Holidays">
      {data.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No holidays are set up for the year ahead. HR adds them in HR settings.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)]" aria-label="Upcoming holidays">
          {data.map((h) => (
            <li key={h.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="w-40 shrink-0 text-[color:var(--text-muted)]">{holidayDate(h.date)}</span>
              <span className="min-w-0 flex-1 font-medium">{h.name}</span>
              {h.optional && <StatusPill label="Optional" tone="amber" />}
              {h.toBeConfirmed && <StatusPill label="Date to be confirmed" tone="slate" />}
              {h.location && <span className="text-xs text-[color:var(--text-muted)]">{h.location}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-[color:var(--text-muted)]">You can choose whether to take an optional holiday; ask your manager or HR how to take one.</p>
    </Card>
  );
}

export default function SelfService() {
  const { user } = useAuth();
  const { id: policyParam } = useParams<{ id?: string }>();
  const team = useGet<Team>('/me/hr/team');
  const policies = useGet<MyPolicy[]>('/me/hr/policies');
  // After the policies answer: that call may link the account to the employee, which assigns their tasks.
  const checklists = useGet<MyChecklist[]>(policies.data || policies.error ? '/hrms/checklists?mine=1' : null);
  const myOpenTasks = (checklists.data ?? []).flatMap((c) => c.tasks).filter((t) => !t.done && t.assigneeId?._id === user?.id).length;
  const manages = (team.data?.people.length ?? 0) > 0;
  const toAccept = (policies.data ?? []).filter((p) => p.status !== 'accepted').length;
  const selfTabs = TABS.filter((t) => canAny(user, t.perm));
  const tabs: Array<{ id: string; label: string }> = [
    ...selfTabs,
    // Ask about your own HR records, and questions to HR (AUT-116).
    ...(selfTabs.length ? [{ id: 'assistant', label: 'Ask HR assistant' }] : []),
    // Your shift (AUT-56): for anyone with self-service.
    ...(selfTabs.length ? [{ id: 'shift', label: 'My shift' }] : []),
    // Company holidays (AUT-401).
    ...(selfTabs.length ? [{ id: 'holidays', label: 'Holidays' }] : []),
    // Your documents (AUT-63), and the ones HR asked you for.
    ...(selfTabs.length ? [{ id: 'documents', label: 'Documents' }] : []),
    // Your trainings (AUT-64).
    ...(selfTabs.length ? [{ id: 'training', label: 'Training' }] : []),
    // Anonymous surveys you were asked (AUT-190).
    ...(selfTabs.length ? [{ id: 'surveys', label: 'Surveys' }] : []),
    // Your warnings and grievances (AUT-65).
    ...(selfTabs.length ? [{ id: 'cases', label: 'Warnings & grievances' }] : []),
    // Ask procurement to buy something (AUT-201).
    ...(selfTabs.length ? [{ id: 'purchases', label: 'Purchase requests' }] : []),
    // Resigning (AUT-181).
    ...(selfTabs.length ? [{ id: 'resign', label: 'Resign' }] : []),
    ...((policies.data?.length ?? 0) > 0 ? [{ id: 'policies', label: toAccept ? `Policies (${toAccept})` : 'Policies' }] : []),
    ...((checklists.data?.length ?? 0) > 0 ? [{ id: 'checklists', label: myOpenTasks ? `Checklists (${myOpenTasks})` : 'Checklists' }] : []),
    ...(manages ? [{ id: 'team', label: 'My team' }] : []),
  ];
  const [tab, setTab] = useState<string>(() => (policyParam ? 'policies' : new URLSearchParams(window.location.search).get('tab') ?? tabs[0]?.id ?? 'profile'));
  const active = tabs.find((t) => t.id === tab) ?? tabs[0];
  return (
    <SectionPage title="Me" subtitle="Your leave, attendance, payslips, expense claims, policies and more.">
      {toAccept > 0 && active?.id !== 'policies' && (
        <button type="button" onClick={() => setTab('policies')} className="w-full text-left rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm">
          You have {toAccept} {toAccept === 1 ? 'policy' : 'policies'} to read and accept. <span className="text-[color:var(--accent)]">Open</span>
        </button>
      )}
      {tabs.length === 0 ? (
        <Card>
          <p className="text-sm text-[color:var(--text-muted)]">Self-service isn't enabled for your role. An administrator can grant the "Self-service" permissions.</p>
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap gap-1 border-b border-[color:var(--border-subtle)]">
            {tabs.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-2 text-sm -mb-px border-b-2 ${active?.id === t.id ? 'border-[color:var(--accent)] font-semibold' : 'border-transparent text-[color:var(--text-muted)]'}`}
              >
                {t.label}
              </button>
            ))}
          </div>
          {active?.id === 'profile' && <ProfileTab />}
          {active?.id === 'leave' && <LeaveTab />}
          {active?.id === 'attendance' && <AttendanceTab />}
          {active?.id === 'assistant' && <HrAssistant />}
          {active?.id === 'shift' && <MyShiftCard />}
          {active?.id === 'holidays' && <MyHolidaysCard />}
          {active?.id === 'documents' && <MyDocumentsCard />}
          {active?.id === 'training' && <MyTrainingCard />}
          {active?.id === 'cases' && <MyCasesCard />}
          {active?.id === 'surveys' && <MySurveysCard />}
          {active?.id === 'payslips' && <PayslipsTab />}
          {active?.id === 'expenses' && <ExpensesTab />}
          {active?.id === 'assets' && <AssetsTab />}
          {active?.id === 'purchases' && <PurchaseRequestsTab />}
          {active?.id === 'directory' && <DirectoryTab />}
          {active?.id === 'team' && team.data && <TeamTab team={team.data} reload={team.reload} />}
          {active?.id === 'team' && <TeamResignations />}
          {active?.id === 'resign' && <ResignTab />}
          {active?.id === 'checklists' && checklists.data && <ChecklistsTab list={checklists.data} userId={user?.id ?? ''} reload={checklists.reload} />}
          {active?.id === 'policies' && policies.data && <PoliciesTab list={policies.data} reload={policies.reload} openId={policyParam ?? null} />}
        </>
      )}
    </SectionPage>
  );
}
