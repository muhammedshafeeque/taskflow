import { createPortal } from 'react-dom';
import { useMemo, useState } from 'react';
import TimesheetSubmissions from '../components/TimesheetSubmissions';
import TimesheetDraft from '../components/timesheet/TimesheetDraft';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { EditIcon } from '../components/icons/NavigationIcons';
import {
  timesheetApi,
  workLogsApi,
  type TimesheetResult,
  type TimesheetDetailItem,
  resourcesApi,
} from '../lib/api';
import DateInputDDMMYYYY from '../components/DateInputDDMMYYYY';
import { formatMinutes, parseDuration } from '../components/issue/workLogFormat';
import {
  formatDateDDMMYYYY,
  formatWeekdayDateDDMMYYYY,
  parseToLocalDate,
  toIsoDateString,
  todayIsoDate,
} from '../lib/dateFormat';
import { useLoad } from '../lib/useLoad';
import { useResetOn } from '../lib/useResetOn';

function formatMinutesCell(minutes: number | undefined): string {
  if (!minutes || minutes <= 0) return '';
  // Days of the workspace's working-day length (AUT-244).
  return formatMinutes(minutes);
}

function TimesheetDetailsModal({
  open,
  onClose,
  userId,
  userName,
  date,
  currentUserId,
  token,
  onUpdated,
}: {
  open: boolean;
  onClose: () => void;
  userId: string;
  userName: string;
  date: string;
  currentUserId?: string;
  token: string | null;
  onUpdated: () => void;
}) {
  const { user } = useAuth();
  const workspaceKey = user?.activeOrganizationId ?? '';
  const [items, setItems] = useState<TimesheetDetailItem[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editMinutes, setEditMinutes] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editBillable, setEditBillable] = useState(true);
  const [saving, setSaving] = useState(false);

  const detailsKey = open && token ? `${token}|${userId}|${date}|${workspaceKey}` : null;
  // Opening another day starts empty (adjusted while rendering: AUT-69).
  useResetOn(detailsKey, () => setItems([]));
  const { loading } = useLoad(detailsKey, async (active) => {
    const res = await timesheetApi.getDetails(userId, date, token!);
    if (active() && res.success && res.data) setItems(res.data);
  });

  const canEdit = currentUserId === userId;

  function startEdit(item: TimesheetDetailItem) {
    setEditBillable(item.billable !== false);
    setEditingId(item._id);
    setEditMinutes(formatMinutes(item.minutesSpent));
    setEditDescription(item.description ?? '');
  }

  function cancelEdit() {
    setEditingId(null);
  }

  async function saveEdit() {
    if (!editingId || !token) return;
    const item = items.find((i) => i._id === editingId);
    if (!item) return;
    const minutes = parseDuration(editMinutes);
    if (!minutes) return;
    setSaving(true);
    const res = await workLogsApi.update(
      item.issueId,
      editingId,
      { minutesSpent: minutes, description: editDescription.trim() || undefined, billable: editBillable },
      token
    );
    setSaving(false);
    if (res.success && res.data) {
      setItems((prev) =>
        prev.map((i) =>
          i._id === editingId
            ? {
                ...i,
                minutesSpent: minutes,
                description: editDescription.trim() || undefined,
                billable: editBillable,
              }
            : i
        )
      );
      setEditingId(null);
      onUpdated();
    }
  }

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-fade-in"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg max-h-[85vh] overflow-hidden rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] shadow-xl flex flex-col animate-scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[color:var(--text-primary)]">
              Time logged — {userName}
            </h2>
            <p className="text-[11px] text-[color:var(--text-muted)] mt-0.5">
              {formatWeekdayDateDDMMYYYY(date)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)]"
            aria-label="Close"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="flex-1 overflow-auto p-4">
          {loading ? (
            <p className="text-xs text-[color:var(--text-muted)]">Loading…</p>
          ) : items.length === 0 ? (
            <p className="text-xs text-[color:var(--text-muted)]">No time logged for this day.</p>
          ) : (
            <ul className="space-y-3">
              {items.map((item) => (
                <li
                  key={item._id}
                  className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-3"
                >
                  {editingId === item._id ? (
                    <div className="space-y-2">
                      <input
                        type="text"
                        value={editMinutes}
                        onChange={(e) => setEditMinutes(e.target.value)}
                        placeholder="e.g. 2h 30m"
                        className="w-full px-2 py-1.5 rounded text-xs bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)]"
                      />
                      <textarea
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                        placeholder="Remark (optional)"
                        rows={2}
                        className="w-full px-2 py-1.5 rounded text-xs bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] resize-none"
                      />
                      <label className="flex items-center gap-1.5 text-[11px] text-[color:var(--text-muted)]">
                        <input type="checkbox" checked={editBillable} onChange={(e) => setEditBillable(e.target.checked)} /> Billable
                      </label>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={saveEdit}
                          disabled={saving}
                          className="btn-primary px-2 py-1 rounded text-xs disabled:opacity-50"
                        >
                          {saving ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          type="button"
                          onClick={cancelEdit}
                          className="px-2 py-1 rounded text-xs border border-[color:var(--border-subtle)] text-[color:var(--text-muted)]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <Link
                          to={`/projects/${item.projectId}/issues/${encodeURIComponent(item.issueKey)}`}
                          className="font-mono text-xs font-medium text-[color:var(--accent)] hover:underline"
                        >
                          {item.issueKey}
                        </Link>
                        <span className="text-xs font-medium text-[color:var(--text-primary)] shrink-0">
                          {formatMinutes(item.minutesSpent)}
                        </span>
                      </div>
                      <p className="text-xs text-[color:var(--text-primary)] mt-1 truncate" title={item.issueTitle}>
                        {item.issueTitle}
                      </p>
                      {item.projectName && (
                        <p className="text-[10px] text-[color:var(--text-muted)] mt-0.5">{item.projectName}</p>
                      )}
                      {item.description && (
                        <p className="text-[11px] text-[color:var(--text-muted)] mt-1.5 italic border-l-2 border-[color:var(--border-subtle)] pl-2">
                          {item.description}
                        </p>
                      )}
                      <div className="mt-1 flex gap-1.5 text-[10px]">
                        {item.billable === false && <span className="rounded bg-slate-500/15 px-1.5 py-0.5">non-billable</span>}
                        {item.approvalStatus && item.approvalStatus !== 'draft' && <span className="rounded bg-[color:var(--accent)]/15 px-1.5 py-0.5">{item.approvalStatus}</span>}
                      </div>
                      {canEdit && (item.approvalStatus === 'draft' || item.approvalStatus === 'rejected' || !item.approvalStatus) && (
                        <button
                          type="button"
                          onClick={() => startEdit(item)}
                          title="Edit"
                          className="mt-2 inline-flex items-center gap-1 text-[10px] text-[color:var(--accent)] hover:underline"
                        >
                          <EditIcon className="w-3 h-3" />
                          Edit
                        </button>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

export default function Timesheet() {
  const { projectId } = useParams<{ projectId?: string }>();
  const { token, user } = useAuth();
  const workspaceKey = user?.activeOrganizationId ?? '';
  const [data, setData] = useState<TimesheetResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<{
    userId: string;
    userName: string;
    date: string;
  } | null>(null);
  const [startDate, setStartDate] = useState(() => {
    const end = new Date();
    const start = new Date(end);
    start.setDate(end.getDate() - 6);
    return toIsoDateString(start);
  });
  const [endDate, setEndDate] = useState(() => todayIsoDate());
  const [loggedCount, setLoggedCount] = useState(0);
  const [exporting, setExporting] = useState(false);
  // AUT-375: someone who can see more than their own time can pick one person or team.
  const [pickUser, setPickUser] = useState('');
  const [pickTeam, setPickTeam] = useState('');
  const [people, setPeople] = useState<Array<{ id: string; name: string }>>([]);
  const [teams, setTeams] = useState<Array<{ _id: string; name: string }> | null>(null);
  const pick = { userId: pickUser || undefined, teamId: pickTeam || undefined };

  const refreshData = () => {
    if (!token) return;
    const fetch = projectId
      ? timesheetApi.getProject(projectId, startDate, endDate, token)
      : timesheetApi.getGlobal(startDate, endDate, token, pick);
    fetch.then((res) => {
      if (res.success && res.data) setData(res.data);
    });
  };

  async function handleExportExcel() {
    if (!token) return;
    setExporting(true);
    const res = await timesheetApi.downloadExcel(startDate, endDate, token, projectId ? undefined : pick);
    setExporting(false);
    if (!res.success) setError(res.message ?? 'Export failed');
  }

  const { loading } = useLoad(token ? `${token}|${projectId}|${startDate}|${endDate}|${workspaceKey}|${pickUser}|${pickTeam}` : null, async (active) => {
    setError(null);
    try {
      const res = await (projectId
        ? timesheetApi.getProject(projectId, startDate, endDate, token!)
        : timesheetApi.getGlobal(startDate, endDate, token!, pick));
      if (!active()) return;
      if (res.success && res.data) {
        setData(res.data);
        // The people to pick from: everyone shown when nothing is picked.
        if (!projectId && !pickUser && !pickTeam && res.data.scope && res.data.scope !== 'self') {
          setPeople(res.data.byUser.map((u) => ({ id: u.userId, name: u.userName })));
          if (teams === null) void resourcesApi.listTeams(token!).then((t) => active() && setTeams(t.success && Array.isArray(t.data) ? t.data.map((x) => ({ _id: x.id, name: x.name })) : []));
        }
      }
      else setError(res.message || 'Failed to load timesheet');
    } catch {
      if (active()) setError('Failed to load timesheet');
    }
  });

  const dateColumns = useMemo(() => {
    const start = parseToLocalDate(startDate);
    const end = parseToLocalDate(endDate);
    if (!start || !end) return [];
    const dates: string[] = [];
    const cursor = new Date(start);
    while (cursor <= end) {
      dates.push(toIsoDateString(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }
    return dates;
  }, [startDate, endDate]);

  return (
    <div className="p-6 space-y-6">
      {!projectId && (
        <>
          <TimesheetDraft
            key={workspaceKey}
            onChanged={() => {
              setLoggedCount((n) => n + 1);
              refreshData();
            }}
          />
          <TimesheetSubmissions key={`${workspaceKey}-${loggedCount}`} />
        </>
      )}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-[color:var(--text-primary)]">Timesheet</h1>
          <p className="text-xs text-[color:var(--text-muted)] mt-1">
            {projectId
              ? 'Time logged by team members per day in this project.'
              : data?.scope === 'all'
                ? 'Time logged per day by everyone in this workspace, across all projects.'
                : data?.scope === 'team'
                  ? 'Time logged per day by you and the people you look after, across the workspace projects.'
                  : 'Your time logged per day across all projects you are enrolled in.'}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {!projectId && (data?.scope === 'all' || data?.scope === 'team' || pickUser || pickTeam) && (
            <>
              <div>
                <label className="block text-[11px] font-medium text-[color:var(--text-primary)] mb-1">Person</label>
                <select aria-label="Person" value={pickUser} onChange={(e) => setPickUser(e.target.value)} className="px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)]">
                  <option value="">Everyone</option>
                  {people.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </div>
              {(teams ?? []).length > 0 && (
                <div>
                  <label className="block text-[11px] font-medium text-[color:var(--text-primary)] mb-1">Team</label>
                  <select aria-label="Team" value={pickTeam} onChange={(e) => setPickTeam(e.target.value)} className="px-2 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)]">
                    <option value="">All teams</option>
                    {(teams ?? []).map((t) => (
                      <option key={t._id} value={t._id}>{t.name}</option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
          <div>
            <label className="block text-[11px] font-medium text-[color:var(--text-primary)] mb-1">
              From
            </label>
            <DateInputDDMMYYYY
              value={startDate}
              onChange={setStartDate}
              className="px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 w-[10.5rem]"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-[color:var(--text-primary)] mb-1">
              To
            </label>
            <DateInputDDMMYYYY
              value={endDate}
              onChange={setEndDate}
              className="px-3 py-1.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-xs text-[color:var(--text-primary)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 w-[10.5rem]"
            />
          </div>
          <button
            type="button"
            onClick={handleExportExcel}
            disabled={exporting}
            className="btn-primary px-3 py-1.5 rounded-md text-xs flex items-center gap-1.5 disabled:opacity-50"
          >
            {exporting ? (
              'Exporting…'
            ) : (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                Download Excel
              </>
            )}
          </button>
        </div>
      </div>

      {loading && <p className="text-[color:var(--text-muted)] text-xs">Loading timesheet…</p>}
      {error && !loading && (
        <p className="text-red-400 text-sm">Error loading timesheet: {error}</p>
      )}

      {!loading && !error && data && (
        <div className="overflow-auto rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
          <table className="min-w-full text-xs border-collapse">
            <thead>
              <tr className="bg-[color:var(--bg-elevated)]">
                <th className="sticky left-0 z-10 bg-[color:var(--bg-elevated)] px-4 py-2 text-left font-medium text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
                  User
                </th>
                {dateColumns.map((d) => (
                  <th
                    key={d}
                    className="px-3 py-2 text-[11px] font-medium text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)] whitespace-nowrap"
                  >
                    {formatDateDDMMYYYY(d)}
                  </th>
                ))}
                <th className="px-4 py-2 text-[11px] font-medium text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)] whitespace-nowrap">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {data.byUser.map((row) => (
                <tr key={row.userId} className="even:bg-[color:var(--bg-elevated)]">
                  <td className="sticky left-0 z-10 bg-[color:var(--bg-elevated)] px-4 py-2 text-[color:var(--text-primary)] border-b border-[color:var(--border-subtle)] whitespace-nowrap">
                    {row.userName}
                  </td>
                  {dateColumns.map((d) => {
                    const mins = row.byDate[d];
                    const hasTime = mins && mins > 0;
                    return (
                      <td
                        key={d}
                        className={`px-3 py-2 text-[11px] border-b border-[color:var(--border-subtle)] text-center align-middle ${
                          hasTime
                            ? 'text-[color:var(--text-primary)] cursor-pointer hover:bg-[color:var(--bg-elevated)] hover:underline'
                            : 'text-[color:var(--text-muted)]'
                        }`}
                        onClick={() =>
                          hasTime && setModal({ userId: row.userId, userName: row.userName, date: d })
                        }
                        role={hasTime ? 'button' : undefined}
                        tabIndex={hasTime ? 0 : undefined}
                        onKeyDown={(e) =>
                          hasTime &&
                          (e.key === 'Enter' || e.key === ' ') &&
                          setModal({ userId: row.userId, userName: row.userName, date: d })
                        }
                      >
                        {formatMinutesCell(mins)}
                      </td>
                    );
                  })}
                  <td className="px-4 py-2 text-[11px] text-[color:var(--text-primary)] border-b border-[color:var(--border-subtle)] text-right font-medium">
                    {formatMinutesCell(row.total)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-[color:var(--bg-elevated)]">
                <td className="sticky left-0 z-10 bg-[color:var(--bg-elevated)] px-4 py-2 text-[11px] font-medium text-[color:var(--text-muted)] border-t border-[color:var(--border-subtle)]">
                  Total
                </td>
                {dateColumns.map((d) => (
                  <td
                    key={d}
                    className="px-3 py-2 text-[11px] text-[color:var(--text-primary)] border-t border-[color:var(--border-subtle)] text-center font-medium"
                  >
                    {formatMinutesCell(data.byDate[d])}
                  </td>
                ))}
                <td className="px-4 py-2 text-[11px] text-[color:var(--text-primary)] border-t border-[color:var(--border-subtle)] text-right font-semibold">
                  {formatMinutesCell(
                    Object.values(data.byDate ?? {}).reduce((sum, m) => sum + m, 0)
                  )}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {modal && (
        <TimesheetDetailsModal
          open={!!modal}
          onClose={() => setModal(null)}
          userId={modal.userId}
          userName={modal.userName}
          date={modal.date}
          currentUserId={user?.id}
          token={token ?? null}
          onUpdated={refreshData}
        />
      )}
    </div>
  );
}
