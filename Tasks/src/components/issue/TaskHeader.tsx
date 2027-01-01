import { useState, useRef, useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  FiArrowLeft,
  FiChevronRight,
  FiCopy,
  FiCornerDownRight,
  FiCornerUpRight,
  FiGitMerge,
  FiLink,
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

  return (
    <div className="space-y-3">

      {/* Row 1: breadcrumb left | actions right */}
      <div className="flex items-center justify-between gap-3">

        {/* Breadcrumb */}
        <div className="flex items-center gap-1.5 min-w-0 text-[12px] text-[color:var(--text-muted)]">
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
            <Link to={issuesListPath} className="truncate font-medium hover:text-[color:var(--text-primary)] transition-colors">
              {projectName || 'Issues'}
            </Link>
          ) : (
            projectName && <span className="truncate">{projectName}</span>
          )}
          <FiChevronRight className="h-3 w-3 opacity-40 shrink-0" />
          <span className="hidden sm:inline shrink-0">Work items</span>
          <FiChevronRight className="hidden sm:block h-3 w-3 opacity-40 shrink-0" />
          <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded-md bg-[color:var(--accent-subtle)] text-[color:var(--accent)] border border-[color:var(--accent)]/20 shrink-0">
            {issueKey}
          </span>
        </div>

        {/* Actions */}
        <div className="flex items-center gap-1 shrink-0">
          {projectId ? (
            <Link
              to="?create=1"
              className="btn-primary btn-primary-sm h-7 px-3 text-[11px] font-semibold inline-flex items-center gap-1.5"
            >
              <FiPlus className={actionIcon} />
              <span className="hidden sm:inline">New issue</span>
            </Link>
          ) : (
            <button type="button" disabled className="btn-primary btn-primary-sm h-7 px-3 text-[11px] font-semibold inline-flex items-center gap-1.5 opacity-40">
              <FiPlus className={actionIcon} />
              <span className="hidden sm:inline">New issue</span>
            </button>
          )}

          <div className="w-px h-4 bg-[color:var(--border-subtle)] mx-1 shrink-0" />

          {projectId ? (
            <Link to={`?create=1&parent=${issueId}`} className={actionBtnClass} title="Add sub-item">
              <FiCornerDownRight className={actionIcon} />
              <span className="hidden lg:inline">Sub-item</span>
            </Link>
          ) : (
            <button type="button" disabled className={actionBtnClass}>
              <FiCornerDownRight className={actionIcon} />
              <span className="hidden lg:inline">Sub-item</span>
            </button>
          )}
          <button type="button" className={actionBtnClass} disabled={!canLinkAndAttach}
            title="Add relation" onClick={() => onOpenLinkModal?.()}>
            <FiGitMerge className={actionIcon} />
            <span className="hidden lg:inline">Relation</span>
          </button>
          <button type="button" className={actionBtnClass} disabled={!canLinkAndAttach}
            title="Add link" onClick={() => onOpenLinkModal?.()}>
            <FiLink className={actionIcon} />
            <span className="hidden lg:inline">Link</span>
          </button>
          <button type="button" className={actionBtnClass} disabled={!canLinkAndAttach}
            title="Attach a file" onClick={() => onAttach?.()}>
            <FiPaperclip className={actionIcon} />
            <span className="hidden lg:inline">Attach</span>
          </button>

          {pinnable && <PinButton type="issue" id={issueId} />}
          {onClone && (
            <button type="button" className={actionBtnClass} title="Clone issue" onClick={onClone}>
              <FiCopy className={actionIcon} />
              <span className="hidden lg:inline">Clone</span>
            </button>
          )}
          {onMove && (
            <button type="button" className={actionBtnClass} title="Move to another project" onClick={onMove}>
              <FiCornerUpRight className={actionIcon} />
              <span className="hidden lg:inline">Move</span>
            </button>
          )}
          {onDelete && (
            <>
              <div className="w-px h-4 bg-[color:var(--border-subtle)] mx-1 shrink-0" />
              <button
                type="button"
                onClick={onDelete}
                title="Delete issue"
                className="inline-flex items-center justify-center gap-1.5 h-7 px-2.5 rounded-md text-[11px] font-medium text-[color:var(--text-muted)] hover:bg-red-500/10 hover:text-red-400 transition-colors"
              >
                <FiTrash2 className={actionIcon} />
                <span className="hidden lg:inline">Delete</span>
              </button>
            </>
          )}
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
