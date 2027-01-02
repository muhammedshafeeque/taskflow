import { Fragment, useState, useRef, useEffect } from 'react';
import type { IconType } from 'react-icons';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  FiArrowLeft,
  FiChevronRight,
  FiCopy,
  FiCornerDownRight,
  FiCornerUpRight,
  FiGitMerge,
  FiLink,
  FiMoreHorizontal,
  FiPaperclip,
  FiPlus,
  FiTrash2,
} from 'react-icons/fi';
import type { Issue } from '../../lib/api';
import { getIssueKey } from '../../lib/api';
import { MetaBadge } from '../MetaBadge';
import PinButton from '../bookmarks/PinButton';

const actionBtnClass =
  'inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md text-[11px] font-medium text-[color:var(--text-muted)] hover:bg-[color:var(--bg-elevated)] hover:text-[color:var(--text-primary)] transition-colors disabled:opacity-40 disabled:pointer-events-none';

const actionIcon = 'h-3.5 w-3.5 shrink-0';

const dangerBtnClass =
  'inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md text-[11px] font-medium text-[color:var(--text-muted)] hover:bg-red-500/10 hover:text-red-400 transition-colors';

/** Button words show when this header's column has room, whatever the window size (AUT-415). */
const labelClass = 'hidden @3xl:inline';

type HeaderAction = {
  id: string;
  label: string;
  short: string;
  icon: IconType;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
};

/** The less used issue actions, in a menu that opens from a More button. */
function MoreActions({ actions }: { actions: HeaderAction[] }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    box.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  };
  return (
    <div ref={box} className="relative">
      <button
        ref={button}
        type="button"
        className={actionBtnClass}
        title="More actions"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <FiMoreHorizontal className={actionIcon} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="More actions"
          onKeyDown={onMenuKey}
          className="absolute right-0 top-8 z-30 min-w-[12rem] rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-1 shadow-lg"
        >
          {actions.map((a) => (
            <button
              key={a.id}
              type="button"
              role="menuitem"
              disabled={a.disabled}
              onClick={() => {
                setOpen(false);
                a.run();
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] disabled:opacity-40 ${a.danger ? 'text-red-400 hover:bg-red-500/10' : 'text-[color:var(--text-primary)] hover:bg-[color:var(--bg-elevated)]'}`}
            >
              <a.icon className={actionIcon} />
              {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface TaskHeaderProps {
  issue: Issue;
  issueId: string;
  projectId?: string;
  projectName?: string;
  canLinkAndAttach?: boolean;
  onOpenLinkModal?: () => void;
  onAttach?: () => void;
  getTypeMeta?: (name: string) => { icon?: string; color?: string } | undefined;
  getPriorityMeta?: (name: string) => { icon?: string; color?: string } | undefined;
  getStatusMeta?: (name: string) => { icon?: string; color?: string } | undefined;
  onUpdateTitle?: (title: string) => void;
  onDelete?: () => void;
  /** Copy the issue, or move it to another project (AUT-125). */
  onClone?: () => void;
  onMove?: () => void;
  /** Pin the issue to Quick Access on Home (AUT-386). */
  pinnable?: boolean;
}

export default function TaskHeader({
  issue,
  issueId,
  projectId,
  projectName,
  canLinkAndAttach = true,
  onOpenLinkModal,
  onAttach,
  getTypeMeta,
  getPriorityMeta,
  getStatusMeta,
  onUpdateTitle,
  onDelete,
  onClone,
  onMove,
  pinnable = false,
}: TaskHeaderProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const issueKey = getIssueKey(issue);
  const issuesListPath = projectId ? `/projects/${projectId}/issues` : '/issues';

  /**
   * Back returns to the screen you came from (board, backlog, dashboard, another issue…) (AUT-73). An issue opened
   * straight from a link or a new tab has no earlier screen in the app (React Router marks that first entry
   * "default"), so it goes to the project's issues instead of leaving the app.
   */
  function goBack() {
    if (location.key !== 'default') navigate(-1);
    else navigate(issuesListPath);
  }
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleValue, setTitleValue] = useState(issue.title);
  const inputRef = useRef<HTMLInputElement>(null);

  // A new title from outside replaces the box's text (adjusted while rendering: AUT-69).
  const [titleFrom, setTitleFrom] = useState(issue.title);
  if (titleFrom !== issue.title) {
    setTitleFrom(issue.title);
    setTitleValue(issue.title);
  }
  useEffect(() => { if (editingTitle) inputRef.current?.focus(); }, [editingTitle]);

  function saveTitle() {
    const trimmed = titleValue.trim();
    if (trimmed && trimmed !== issue.title && onUpdateTitle) onUpdateTitle(trimmed);
    setTitleValue(issue.title);
    setEditingTitle(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); saveTitle(); }
    if (e.key === 'Escape') { setTitleValue(issue.title); setEditingTitle(false); inputRef.current?.blur(); }
  }

  // Relation, link, clone, move and delete: in the row when the column is wide, in a More menu when it is narrow (AUT-415).
  const secondary: HeaderAction[] = [
    { id: 'relation', label: 'Add relation', short: 'Relation', icon: FiGitMerge, disabled: !canLinkAndAttach, run: () => onOpenLinkModal?.() },
    { id: 'link', label: 'Add link', short: 'Link', icon: FiLink, disabled: !canLinkAndAttach, run: () => onOpenLinkModal?.() },
    ...(onClone ? [{ id: 'clone', label: 'Clone issue', short: 'Clone', icon: FiCopy, run: onClone }] : []),
    ...(onMove ? [{ id: 'move', label: 'Move to another project', short: 'Move', icon: FiCornerUpRight, run: onMove }] : []),
    ...(onDelete ? [{ id: 'delete', label: 'Delete issue', short: 'Delete', icon: FiTrash2, danger: true, run: onDelete }] : []),
  ];

  return (
    <div className="space-y-3">

      {/* Row 1: breadcrumb left | actions right. The row sizes itself by its own width, not the window's, because the
          sidebar and the Details panel make this column narrow on a wide screen (AUT-415). When it is narrow, the less
          used actions go into a More menu, and if there is still no room the actions wrap under the breadcrumb, so
          nothing covers the issue key. */}
      <div className="@container">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          {/* Breadcrumb */}
          <nav aria-label="Breadcrumb" className="flex min-w-0 max-w-full flex-[1_1_16rem] items-center gap-1.5 text-[12px] text-[color:var(--text-muted)]">
            <button
              type="button"
              onClick={goBack}
              className="inline-flex items-center gap-1 font-medium hover:text-[color:var(--text-primary)] transition-colors shrink-0"
            >
              <FiArrowLeft className="h-3.5 w-3.5" />
              <span>Back</span>
            </button>
            <span className="mx-1 h-3 w-px bg-[color:var(--border-subtle)] shrink-0" aria-hidden />
            {projectId ? (
              <Link
                to={issuesListPath}
                title={projectName || 'Issues'}
                className="min-w-[3rem] truncate font-medium hover:text-[color:var(--text-primary)] transition-colors"
              >
                {projectName || 'Issues'}
              </Link>
            ) : (
              projectName && (
                <span className="min-w-[3rem] truncate" title={projectName}>
                  {projectName}
                </span>
              )
            )}
            <FiChevronRight className="h-3 w-3 opacity-40 shrink-0" aria-hidden />
            <span className="hidden @md:inline shrink-0">Work items</span>
            <FiChevronRight className="hidden @md:block h-3 w-3 opacity-40 shrink-0" aria-hidden />
            <span
              data-testid="issue-key"
              className="font-mono text-[11px] font-bold px-2 py-0.5 rounded-md bg-[color:var(--accent-subtle)] text-[color:var(--accent)] border border-[color:var(--accent)]/20 shrink-0 whitespace-nowrap"
            >
              {issueKey}
            </span>
          </nav>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-1">
            {projectId ? (
              <Link
                to="?create=1"
                aria-label="New issue"
                className="btn-primary btn-primary-sm h-7 px-3 text-[11px] font-semibold inline-flex items-center gap-1.5"
              >
                <FiPlus className={actionIcon} />
                <span className="hidden @md:inline">New issue</span>
              </Link>
            ) : (
              <button
                type="button"
                disabled
                aria-label="New issue"
                className="btn-primary btn-primary-sm h-7 px-3 text-[11px] font-semibold inline-flex items-center gap-1.5 opacity-40"
              >
                <FiPlus className={actionIcon} />
                <span className="hidden @md:inline">New issue</span>
              </button>
            )}

            <div className="w-px h-4 bg-[color:var(--border-subtle)] mx-1 shrink-0" aria-hidden />

            {projectId ? (
              <Link to={`?create=1&parent=${issueId}`} className={actionBtnClass} title="Add sub-item" aria-label="Add sub-item">
                <FiCornerDownRight className={actionIcon} />
                <span className={labelClass}>Sub-item</span>
              </Link>
            ) : (
              <button type="button" disabled className={actionBtnClass} title="Add sub-item" aria-label="Add sub-item">
                <FiCornerDownRight className={actionIcon} />
                <span className={labelClass}>Sub-item</span>
              </button>
            )}
            <button type="button" className={actionBtnClass} disabled={!canLinkAndAttach} title="Attach a file" aria-label="Attach a file" onClick={() => onAttach?.()}>
              <FiPaperclip className={actionIcon} />
              <span className={labelClass}>Attach</span>
            </button>
            {pinnable && <PinButton type="issue" id={issueId} />}

            {/* Wide column: every action in the row. */}
            <div className="hidden @5xl:flex items-center gap-1">
              {secondary.map((a) => (
                <Fragment key={a.id}>
                  {a.danger && <div className="w-px h-4 bg-[color:var(--border-subtle)] mx-1 shrink-0" aria-hidden />}
                  <button
                    type="button"
                    className={a.danger ? dangerBtnClass : actionBtnClass}
                    disabled={a.disabled}
                    title={a.label}
                    aria-label={a.label}
                    onClick={a.run}
                  >
                    <a.icon className={actionIcon} />
                    <span className={labelClass}>{a.short}</span>
                  </button>
                </Fragment>
              ))}
            </div>
            {/* Narrow column: the rest in a More menu. */}
            {secondary.length > 0 && (
              <div className="@5xl:hidden">
                <MoreActions actions={secondary} />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Row 2: title */}
      {editingTitle ? (
        <input
          ref={inputRef}
          type="text"
          value={titleValue}
          onChange={(e) => setTitleValue(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={handleKeyDown}
          className="block w-full text-2xl sm:text-3xl font-bold text-[color:var(--text-primary)] leading-tight bg-transparent border-b-2 border-[color:var(--accent)] pb-1 focus:outline-none"
          placeholder="Issue title"
        />
      ) : (
        <h1
          className={`text-2xl sm:text-3xl font-bold text-[color:var(--text-primary)] leading-tight break-words ${onUpdateTitle ? 'cursor-text' : ''}`}
          onClick={() => onUpdateTitle && setEditingTitle(true)}
          title={onUpdateTitle ? 'Click to edit title' : undefined}
        >
          {issue.title}
        </h1>
      )}

      {/* Row 3: meta badges */}
      {(getTypeMeta || getPriorityMeta || getStatusMeta) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {getTypeMeta && <MetaBadge label={issue.type} meta={getTypeMeta(issue.type)} />}
          {getPriorityMeta && <MetaBadge label={issue.priority} meta={getPriorityMeta(issue.priority)} />}
          {getStatusMeta && <MetaBadge label={issue.status} meta={getStatusMeta(issue.status)} />}
        </div>
      )}
    </div>
  );
}
