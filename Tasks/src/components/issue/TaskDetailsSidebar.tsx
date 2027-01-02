import { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import type { Issue, Project, User, WorkLog, Sprint } from '../../lib/api';
import { MetaIconGlyph, type MetaIconKey } from '../../pages/ProjectSettings';
import { formatMinutes, parseDuration } from './workLogFormat';
import WatchButton from './WatchButton';
import DateInputDDMMYYYY from '../DateInputDDMMYYYY';
import { formatDateDDMMYYYY, toIsoDatePart } from '../../lib/dateFormat';
import { normalizeFixVersionIds } from '../../lib/issueVersions';
import { PersonSelect, toPeople } from '../people';
import { IssueTimeTracking } from './IssueTimeTracking';
import { useAuth } from '../../contexts/useAuth';
import { modKeyName } from '../../lib/shortcutKeys';

function formatDate(s: string | undefined) {
  if (!s) return '—';
  return formatDateDDMMYYYY(s);
}

function getInitials(name: string) {
  return name
    .split(/\s+/)
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function getAvatarBg(name: string): string {
  const palette = ['#388bfd', '#3fb950', '#d29922', '#bc8cff', '#f85149', '#e8912d', '#58b9de', '#79c0ff'];
  let hash = 0;
  for (const char of name) hash = char.charCodeAt(0) + ((hash << 5) - hash);
  return palette[Math.abs(hash) % palette.length];
}

interface TaskDetailsSidebarProps {
  issue: Issue;
  project: Project | null;
  projectId?: string;
  users: User[];
  watchers: { user: { _id: string; name: string; email: string } }[];
  watching: boolean;
  watchingLoading?: boolean;
  watchersError?: string;
  currentUserId?: string;
  onWatch: () => void;
  onUnwatch: () => void;
  statusList: string[];
  typeList: string[];
  priorityList: string[];
  getTypeMeta: (name: string) => { color?: string; icon?: string } | undefined;
  getPriorityMeta: (name: string) => { color?: string; icon?: string } | undefined;
  getStatusMeta: (name: string) => { color?: string; icon?: string } | undefined;
  updatingField: string | null;
  newLabel: string;
  workLogs: WorkLog[];
  canViewTime: boolean;
  canLogTime: boolean;
  onUpdateField: (
    field:
      | 'status'
      | 'type'
      | 'priority'
      | 'assignee'
      | 'dueDate'
      | 'startDate'
      | 'baselineDueDate'
      | 'baselineStartDate'
      | 'storyPoints'
      | 'timeEstimateMinutes'
      | 'remainingEstimateMinutes'
      | 'sprint',
    value: string | number | null
  ) => void;
  onUpdateFixVersions: (versions: string[]) => void;
  onUpdateAffectsVersions: (versions: string[]) => void;
  onAddLabel: () => void;
  onRemoveLabel: (label: string) => void;
  /** Whether this person may change the issue's labels; without it the remove buttons and Add box are hidden (AUT-416). */
  canEditLabels?: boolean;
  onNewLabelChange: (value: string) => void;
  onOpenTimeLog: () => void;
  sprints?: Sprint[];
}

const inputBase =
  'w-full px-3 py-1.5 rounded-md bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-xs focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:border-[color:var(--accent)] transition-colors';

function InlineSelect<T extends string>({
  value,
  options,
  displayValue,
  onChange,
  disabled,
  className = '',
  renderOption,
}: {
  value: T;
  options: { value: T; label: string }[];
  displayValue?: string;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  renderOption?: (opt: { value: T; label: string }) => React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setEditing(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [editing]);

  const label = options.find((o) => o.value === value)?.label ?? displayValue ?? value;

  if (editing) {
    return (
      <div ref={ref} className={className}>
        <select
          value={value}
          onChange={(e) => {
            onChange(e.target.value as T);
            setEditing(false);
          }}
          onBlur={() => setEditing(false)}
          disabled={disabled}
          autoFocus
          className={`${inputBase} cursor-pointer`}
        >
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => !disabled && setEditing(true)}
      disabled={disabled}
      className={`w-full text-left px-3 py-1.5 rounded-md min-h-[34px] text-xs transition-colors hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:ring-inset ${className}`}
    >
      {renderOption ? renderOption({ value, label }) : <span className="text-[color:var(--text-primary)]">{label}</span>}
    </button>
  );
}

function InlineDate({
  value,
  onChange,
  disabled,
  placeholder = '—',
}: {
  value: string;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setEditing(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [editing]);

  const display = value ? formatDate(value) : placeholder;
  const isHot = value
    ? (() => {
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) return false;
        const today = new Date();
        const normalize = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
        return normalize(d) <= normalize(today);
      })()
    : false;

  if (editing) {
    return (
      <div ref={ref}>
        <DateInputDDMMYYYY
          value={toIsoDatePart(value)}
          onChange={(iso) => onChange(iso || null)}
          allowEmpty
          disabled={disabled}
          className={`${inputBase} cursor-text`}
          onCommit={() => setEditing(false)}
        />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => !disabled && setEditing(true)}
      disabled={disabled}
      className={`w-full text-left px-3 py-2 rounded-md min-h-[36px] text-xs hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:ring-inset transition-colors ${
        isHot ? 'text-red-400 font-medium' : 'text-[color:var(--text-primary)]'
      }`}
    >
      {display}
    </button>
  );
}

function InlineEstimate({
  valueMinutes,
  onChange,
  disabled,
}: {
  valueMinutes: number | undefined;
  onChange: (minutes: number | null) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const display = valueMinutes != null && valueMinutes > 0 ? formatMinutes(valueMinutes) : '—';

  function handleDone() {
    const trimmed = inputValue.trim();
    if (!trimmed) {
      onChange(null);
      setEditing(false);
      setError(null);
      return;
    }
    const minutes = parseDuration(trimmed);
    if (minutes == null || minutes <= 0) {
      setError('e.g. 1h 2m 10s');
      return;
    }
    setError(null);
    onChange(minutes);
    setEditing(false);
  }

  if (editing) {
    return (
      <div>
        <input
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleDone()}
          onBlur={handleDone}
          disabled={disabled}
          autoFocus
          placeholder="e.g. 1h 2m 10s"
          className={`${inputBase} ${error ? 'border-red-400' : ''}`}
        />
        {error && <p className="type-meta text-red-400 mt-0.5">{error}</p>}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        if (!disabled) {
          setInputValue(valueMinutes != null && valueMinutes > 0 ? formatMinutes(valueMinutes) : '');
          setError(null);
          setEditing(true);
        }
      }}
      disabled={disabled}
      className="w-full text-left px-3 py-2 rounded-md min-h-[36px] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:ring-inset transition-colors"
    >
      {display}
    </button>
  );
}

function InlineStoryPoints({
  value,
  onChange,
  disabled,
}: {
  value: number | undefined;
  onChange: (points: number | null) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [inputValue, setInputValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  if (editing) {
    return (
      <div>
        <input
          type="number"
          min={0}
          step={1}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const trimmed = inputValue.trim();
              if (trimmed === '') {
                onChange(null);
                setEditing(false);
                setError(null);
                return;
              }
              const parsed = Number(trimmed);
              if (!Number.isFinite(parsed) || parsed < 0) {
                setError('Enter a valid non-negative number');
                return;
              }
              onChange(Math.round(parsed));
              setEditing(false);
              setError(null);
            }
          }}
          onBlur={() => {
            const trimmed = inputValue.trim();
            if (trimmed === '') {
              onChange(null);
              setEditing(false);
              setError(null);
              return;
            }
            const parsed = Number(trimmed);
            if (!Number.isFinite(parsed) || parsed < 0) {
              setError('Enter a valid non-negative number');
              return;
            }
            onChange(Math.round(parsed));
            setEditing(false);
            setError(null);
          }}
          disabled={disabled}
          autoFocus
          className={`${inputBase} ${error ? 'border-red-400' : ''}`}
        />
        {error && <p className="type-meta text-red-400 mt-0.5">{error}</p>}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        if (!disabled) {
          setInputValue(value != null ? String(value) : '');
          setError(null);
          setEditing(true);
        }
      }}
      disabled={disabled}
      className="w-full text-left px-3 py-2 rounded-md min-h-[36px] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:ring-inset transition-colors"
    >
      {value != null ? value : '—'}
    </button>
  );
}

export default function TaskDetailsSidebar({
  issue,
  project,
  projectId,
  users,
  watchers,
  watching,
  watchingLoading = false,
  watchersError = '',
  currentUserId,
  onWatch,
  onUnwatch,
  statusList,
  typeList,
  priorityList,
  getTypeMeta,
  getPriorityMeta,
  getStatusMeta,
  updatingField,
  newLabel,
  workLogs,
  canViewTime,
  canLogTime,
  onUpdateField,
  onUpdateFixVersions,
  onUpdateAffectsVersions,
  onAddLabel,
  onRemoveLabel,
  canEditLabels = true,
  onNewLabelChange,
  onOpenTimeLog,
  sprints = [],
}: TaskDetailsSidebarProps) {
  const assigneeId = typeof issue.assignee === 'object' && issue.assignee ? issue.assignee._id : '';
  const reporterName =
    typeof issue.reporter === 'object' && issue.reporter ? issue.reporter.name : '—';

  const totalMinutes = workLogs.reduce((sum, log) => sum + (log.minutesSpent ?? 0), 0);
  const { token } = useAuth();
  const recentLogs = workLogs.slice(0, 3);

  return (
    <aside className="lg:order-none order-first w-full lg:max-w-[340px] lg:min-h-0 lg:flex lg:flex-col lg:overflow-clip">
      <div className="space-y-4 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain lg:pr-1">
        <div className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] card-shadow overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b-2 border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)]">
            <span className="type-label-caps">Details</span>
          </div>

          <div className="divide-y divide-[color:var(--border-subtle)]/70">
            {/* Status */}
            <div className="px-4 py-3">
              <label className="flex items-center gap-1.5 type-label-caps mb-1.5">
                {(() => {
                  const meta = getStatusMeta(issue.status);
                  return (
                    <>
                      {meta?.icon && (
                        <span style={meta.color ? { color: meta.color } : undefined}>
                          <MetaIconGlyph icon={meta.icon as MetaIconKey} className="w-3.5 h-3.5" />
                        </span>
                      )}
                      {meta?.color && (
                        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: meta.color }} aria-hidden />
                      )}
                    </>
                  );
                })()}
                Status
              </label>
              <InlineSelect
                value={issue.status}
                options={statusList.map((s) => ({ value: s, label: s }))}
                onChange={(v) => onUpdateField('status', v)}
                disabled={!!updatingField}
                renderOption={({ label }) => {
                  const meta = getStatusMeta(label);
                  return (
                    <span className="inline-flex items-center gap-1.5 text-[color:var(--text-primary)]">
                      {meta?.icon && (
                        <span style={meta.color ? { color: meta.color } : undefined}>
                          <MetaIconGlyph icon={meta.icon as MetaIconKey} className="w-3.5 h-3.5" />
                        </span>
                      )}
                      <span>{label}</span>
                    </span>
                  );
                }}
              />
            </div>

            {/* Type & Priority */}
            <div className="px-4 py-3 grid grid-cols-2 gap-2.5">
              <div>
                <label className="flex items-center gap-1.5 type-label-caps mb-1.5">
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: getTypeMeta(issue.type)?.color ?? 'rgb(100 116 139)' }} aria-hidden />
                  Type
                </label>
                <InlineSelect
                  value={issue.type}
                  options={typeList.map((t) => ({ value: t, label: t }))}
                  onChange={(v) => onUpdateField('type', v)}
                  disabled={!!updatingField}
                  renderOption={({ label }) => {
                    const meta = getTypeMeta(label);
                    return (
                      <span className="inline-flex items-center gap-1.5 text-[color:var(--text-primary)]">
                        {meta?.icon && (
                          <span style={meta.color ? { color: meta.color } : undefined}>
                            <MetaIconGlyph icon={meta.icon as MetaIconKey} className="w-3.5 h-3.5" />
                          </span>
                        )}
                        <span>{label}</span>
                      </span>
                    );
                  }}
                />
              </div>
              <div>
                <label className="flex items-center gap-1.5 type-label-caps mb-1.5">
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: getPriorityMeta(issue.priority)?.color ?? 'rgb(251 191 36)' }} aria-hidden />
                  Priority
                </label>
                <InlineSelect
                  value={issue.priority}
                  options={priorityList.map((p) => ({ value: p, label: p }))}
                  onChange={(v) => onUpdateField('priority', v)}
                  disabled={!!updatingField}
                  renderOption={({ label }) => {
                    const meta = getPriorityMeta(label);
                    return (
                      <span className="inline-flex items-center gap-1.5 text-[color:var(--text-primary)]">
                        {meta?.icon && (
                          <span style={meta.color ? { color: meta.color } : undefined}>
                            <MetaIconGlyph icon={meta.icon as MetaIconKey} className="w-3.5 h-3.5" />
                          </span>
                        )}
                        <span>{label}</span>
                      </span>
                    );
                  }}
                />
              </div>
            </div>

            {/* People */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                People
              </label>
              <div className="space-y-1.5">
                <div>
                  <span className="block type-sub-label mb-1">Assignee</span>
                  <PersonSelect
                    size="sm"
                    className="border-transparent bg-transparent hover:border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)]"
                    value={assigneeId}
                    onChange={(v) => onUpdateField('assignee', v)}
                    people={toPeople(users)}
                    specialOptions={[{ value: '', label: 'Unassigned' }]}
                    disabled={!!updatingField}
                    aria-label="Assignee"
                  />
                </div>
                <div>
                  <span className="block type-sub-label mb-1">Reporter</span>
                  {reporterName !== '—' ? (
                    <div className="flex items-center gap-2 px-2 py-1.5 rounded-md min-h-[34px]">
                      <span
                        className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white shrink-0"
                        style={{ backgroundColor: getAvatarBg(reporterName) }}
                      >
                        {getInitials(reporterName)}
                      </span>
                      <span className="text-xs text-[color:var(--text-primary)] truncate">{reporterName}</span>
                    </div>
                  ) : (
                    <p className="px-3 py-2 text-xs text-[color:var(--text-muted)]">—</p>
                  )}
                </div>
              </div>
            </div>

            {/* Watchers */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Watchers
              </label>
              <div className="flex items-center gap-2 flex-wrap">
                <WatchButton
                  watching={watching}
                  loading={watchingLoading}
                  onWatch={onWatch}
                  onUnwatch={onUnwatch}
                  size="md"
                  label
                />
              </div>
              {watchersError && (
                <p className="text-xs text-red-400">{watchersError}</p>
              )}
              {watchers.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {watchers.map((w) => {
                    const isYou = currentUserId && w.user._id === currentUserId;
                    const tooltip = `${w.user.name}${w.user.email ? ` (${w.user.email})` : ''}${isYou ? ' — You' : ''}`;
                    return (
                      <span
                        key={w.user._id}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-bold text-white shrink-0"
                        style={{ backgroundColor: getAvatarBg(w.user.name) }}
                        title={tooltip}
                      >
                        {getInitials(w.user.name)}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Dates */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Dates
              </label>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="block type-sub-label mb-1">Due</span>
                  <InlineDate
                    value={issue.dueDate ?? ''}
                    onChange={(v) => onUpdateField('dueDate', v)}
                    disabled={!!updatingField}
                  />
                </div>
                <div>
                  <span className="block type-sub-label mb-1">Start</span>
                  <InlineDate
                    value={issue.startDate ?? ''}
                    onChange={(v) => onUpdateField('startDate', v)}
                    disabled={!!updatingField}
                  />
                </div>
              </div>
            </div>

            <div className="px-4 py-3 space-y-2 border-t border-[color:var(--border-subtle)]/60">
              <label className="block type-label-caps">Baseline</label>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="block type-sub-label mb-1">Baseline due</span>
                  <InlineDate
                    value={issue.baselineDueDate ?? ''}
                    onChange={(v) => onUpdateField('baselineDueDate', v)}
                    disabled={!!updatingField}
                  />
                </div>
                <div>
                  <span className="block type-sub-label mb-1">Baseline start</span>
                  <InlineDate
                    value={issue.baselineStartDate ?? ''}
                    onChange={(v) => onUpdateField('baselineStartDate', v)}
                    disabled={!!updatingField}
                  />
                </div>
              </div>
            </div>

            {/* Versions */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Versions
              </label>
              {project?.versions && project.versions.length > 0 ? (
                <div className="space-y-2">
                  <VersionMultiSelect
                    label="Fix version"
                    value={normalizeFixVersionIds(issue.fixVersion)}
                    options={project.versions}
                    onChange={onUpdateFixVersions}
                    disabled={!!updatingField}
                  />
                  <VersionMultiSelect
                    label="Affects versions"
                    value={issue.affectsVersions ?? []}
                    options={project.versions}
                    onChange={onUpdateAffectsVersions}
                    disabled={!!updatingField}
                  />
                </div>
              ) : (
                <div className="rounded-md bg-[color:var(--bg-surface)] border border-[color:var(--border-subtle)] px-3 py-3">
                  <p className="text-xs text-[color:var(--text-muted)]">No versions added</p>
                  {projectId && (
                    <Link
                      to={`/projects/${projectId}/versions`}
                      className="mt-2 inline-block text-xs text-[color:var(--text-primary)] hover:underline transition-colors"
                    >
                      Add versions →
                    </Link>
                  )}
                </div>
              )}
            </div>

            {/* Estimate */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Estimate
              </label>
              <InlineEstimate
                valueMinutes={issue.timeEstimateMinutes}
                onChange={(v) => onUpdateField('timeEstimateMinutes', v)}
                disabled={!!updatingField}
              />
              <p className="type-meta">
                e.g. 1h 2m 10s
              </p>
              {/* Original, logged and remaining (AUT-127) */}
              {token && canViewTime && (
                <IssueTimeTracking
                  issueId={issue._id}
                  token={token}
                  refreshKey={`${workLogs.length}|${totalMinutes}|${issue.timeEstimateMinutes ?? ''}|${issue.remainingEstimateMinutes ?? ''}|${issue.updatedAt ?? ''}`}
                  canEdit={!updatingField}
                  onSetRemaining={(v) => onUpdateField('remainingEstimateMinutes', v)}
                />
              )}
            </div>

            {/* Story points */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Story points
              </label>
              <InlineStoryPoints
                value={issue.storyPoints}
                onChange={(v) => onUpdateField('storyPoints', v)}
                disabled={!!updatingField}
              />
            </div>

            {/* Time logged */}
            {(canViewTime || canLogTime) && (
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Time logged
              </label>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-[color:var(--text-primary)]">
                  <span className="text-[color:var(--text-muted)]">Logged </span>
                  <span className="font-medium">{canViewTime || workLogs.length > 0 ? formatMinutes(totalMinutes) : '—'}</span>
                </span>
                {canLogTime && (
                  <button
                    type="button"
                    onClick={onOpenTimeLog}
                    className="h-7 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2.5 text-xs font-medium text-[color:var(--text-primary)] hover:bg-[color:var(--bg-page)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 transition-colors"
                  >
                    Log time
                  </button>
                )}
              </div>
              {recentLogs.length > 0 && (
                <div className="space-y-1 pt-1 border-t border-[color:var(--border-subtle)]/70">
                  {recentLogs.map((log) => (
                    <div
                      key={log._id}
                      className="flex items-center justify-between type-meta"
                    >
                      <span className="truncate">
                        {log.author?.name ?? 'Someone'} ·{' '}
                        {formatDateDDMMYYYY(log.date)}
                      </span>
                      <span className="ml-2 text-[color:var(--text-primary)] font-medium">
                        {formatMinutes(log.minutesSpent)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {canViewTime && workLogs.length === 0 && <p className="type-meta">No time logged yet.</p>}
            </div>
            )}

            {/* Sprint */}
            <div className="px-4 py-3 space-y-2">
              <label className="block type-label-caps">
                Sprint
              </label>
              <InlineSelect
                value={
                  issue.sprint && typeof issue.sprint === 'object'
                    ? issue.sprint._id
                    : (issue.sprint as unknown as string) || ''
                }
                options={[
                  { value: '' as string, label: 'Backlog (no sprint)' },
                  ...sprints.map((s) => ({ value: s._id as string, label: s.name })),
                ]}
                onChange={(v) => onUpdateField('sprint', v || null)}
                disabled={!!updatingField}
              />
            </div>

            {/* Timestamps */}
            <div className="px-4 py-3 bg-[color:var(--bg-elevated)]">
              <div className="flex justify-between type-meta">
                <span>Created</span>
                <span className="text-[color:var(--text-primary)]">{formatDate(issue.createdAt)}</span>
              </div>
              <div className="flex justify-between type-meta mt-1">
                <span>Updated</span>
                <span className="text-[color:var(--text-primary)]">{formatDate(issue.updatedAt)}</span>
              </div>
            </div>

            {/* Labels */}
            <div className="px-4 py-3">
              <label className="block type-label-caps mb-1.5">
                Labels
              </label>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {(issue.labels ?? []).length > 0 ? (
                  (issue.labels ?? []).map((l) => (
                    <span
                      key={l}
                      className={`inline-flex items-center gap-0.5 rounded-md bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[11px] text-[color:var(--text-primary)] ${canEditLabels ? 'pl-2 pr-0' : 'px-2 py-0.5'}`}
                    >
                      {l}
                      {/* Always shown in a muted colour, stronger on hover or focus, with a 24 px target (AUT-416). */}
                      {canEditLabels && (
                        <button
                          type="button"
                          onClick={() => onRemoveLabel(l)}
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[13px] leading-none text-[color:var(--text-muted)] hover:bg-red-500/10 hover:text-red-400 focus-visible:text-red-400 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--accent)] transition-colors"
                          aria-label={`Remove ${l}`}
                          title={`Remove ${l}`}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-[color:var(--text-muted)]">No labels</span>
                )}
              </div>
              {canEditLabels && (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newLabel}
                  onChange={(e) => onNewLabelChange(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), onAddLabel())}
                  placeholder="Add label"
                  className={`flex-1 ${inputBase} py-1.5 text-xs`}
                />
                <button
                  type="button"
                  onClick={onAddLabel}
                  className="px-3 py-1.5 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs font-medium text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] transition-colors"
                >
                  Add
                </button>
              </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}

function VersionMultiSelect({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: string[];
  options: { id: string; name: string }[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setEditing(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [editing]);

  const labels = value.map((id) => options.find((o) => o.id === id)?.name).filter(Boolean);
  const display = labels.length > 0 ? labels.join(', ') : 'None';

  if (editing) {
    return (
      <div ref={ref}>
        <span className="block type-sub-label mb-1">{label}</span>
        <select
          multiple
          value={value}
          onChange={(e) => {
            const selected = Array.from(e.target.selectedOptions, (o) => o.value);
            onChange(selected);
          }}
          onBlur={() => setEditing(false)}
          disabled={disabled}
          autoFocus
          className={`${inputBase} min-h-[80px] cursor-pointer`}
        >
          {options.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
        <p className="type-meta mt-1">{modKeyName()}+click for multiple</p>
      </div>
    );
  }

  return (
    <div>
      <span className="block type-sub-label mb-1">{label}</span>
      <button
        type="button"
        onClick={() => !disabled && setEditing(true)}
        disabled={disabled}
        className="w-full text-left px-3 py-2 rounded-md min-h-[36px] text-xs text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] focus:outline-none focus:ring-1 focus:ring-[color:var(--accent)]/40 focus:ring-inset transition-colors"
      >
        {display === 'None' ? (
          <span className="text-[color:var(--text-muted)]">{display}</span>
        ) : (
          <span className="text-[color:var(--text-primary)]">{display}</span>
        )}
      </button>
    </div>
  );
}
