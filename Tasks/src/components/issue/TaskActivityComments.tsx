import { useState } from 'react';
import type { Issue, Comment, WorkLog, RemainingAdjust } from '../../lib/api';
import TaskHistoryStack from './TaskHistoryStack';
import TaskCommentBox from './TaskCommentBox';
import TaskCommentItem from './TaskCommentItem';
import WorkLogInput from './WorkLogInput';
import WorkLogList from './WorkLogList';

interface TaskActivityCommentsProps {
  issue: Issue;
  comments: Comment[];
  /** All comments on the issue (the list may hold only the newest of them). */
  commentsTotal?: number;
  /** Why comments can't be shown or saved; shown right under the comment box. */
  commentsError?: string;
  onShowOlderComments?: () => void;
  loadingOlderComments?: boolean;
  /** Resolve to `false` when the comment wasn't saved, so the draft is kept. */
  onAddComment: (body: string) => void | boolean | Promise<void | boolean>;
  onUpdateComment?: (commentId: string, body: string) => void | boolean | Promise<void | boolean>;
  submittingComment: boolean;
  editingCommentId?: string | null;
  mentionUsers?: Array<{ _id: string; name: string; email: string }>;
  workLogs: WorkLog[];
  /** Project permissions to see / add time logs. Without either, the Time tab is hidden. */
  canViewTime: boolean;
  canLogTime: boolean;
  currentUserId?: string;
  onAddWorkLog: (payload: { minutesSpent: number; date: string; description?: string; remaining?: RemainingAdjust }) => void;
  onDeleteWorkLog: (id: string) => void;
  submittingWorkLog: boolean;
}

type Tab = 'comments' | 'history' | 'time';

export default function TaskActivityComments({
  issue,
  comments,
  commentsTotal,
  commentsError,
  onShowOlderComments,
  loadingOlderComments = false,
  onAddComment,
  onUpdateComment,
  submittingComment,
  editingCommentId,
  mentionUsers,
  workLogs,
  canViewTime,
  canLogTime,
  currentUserId,
  onAddWorkLog,
  onDeleteWorkLog,
  submittingWorkLog,
}: TaskActivityCommentsProps) {
  const [activeTab, setActiveTab] = useState<Tab>('comments');

  const tabClass = (tab: Tab) =>
    `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap ${
      activeTab === tab
        ? 'bg-[color:var(--accent)] text-white font-semibold shadow-sm'
        : 'text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)] hover:text-[color:var(--text-primary)]'
    }`;

  const badgeClass = (active: boolean) =>
    `min-w-[1.1rem] h-[1.1rem] px-1 inline-flex items-center justify-center rounded-full text-[9px] font-bold ${
      active ? 'bg-white/25 text-white' : 'bg-[color:var(--bg-elevated)] text-[color:var(--text-muted)]'
    }`;

  return (
    <section className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] card-shadow overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)]">
        <span className="type-label-caps shrink-0">Activity</span>
        <div className="flex gap-1">
          <button type="button" onClick={() => setActiveTab('comments')} className={tabClass('comments')}>
            Comments
            {Math.max(commentsTotal ?? 0, comments.length) > 0 && (
              <span className={badgeClass(activeTab === 'comments')}>{Math.max(commentsTotal ?? 0, comments.length)}</span>
            )}
          </button>
          <button type="button" onClick={() => setActiveTab('history')} className={tabClass('history')}>
            History
          </button>
          {(canViewTime || canLogTime) && (
            <button type="button" onClick={() => setActiveTab('time')} className={tabClass('time')}>
              Time
              {workLogs.length > 0 && (
                <span className={badgeClass(activeTab === 'time')}>{workLogs.length}</span>
              )}
            </button>
          )}
        </div>
      </div>

      {activeTab === 'comments' && (
        <div className="px-4 py-4">
          <TaskCommentBox
            onSubmit={onAddComment}
            submitting={submittingComment}
            mentionUsers={mentionUsers}
            placeholder="Add a comment… (supports **bold**, *italic*, `code`, images, videos)"
          />
          {commentsError && (
            <p className="mt-2 text-xs text-red-500 dark:text-red-400" role="alert">
              {commentsError}
            </p>
          )}
          <ul className="space-y-3 mt-4">
            {comments.length === 0 ? (
              <li className="type-meta py-6 text-center italic">No comments yet.</li>
            ) : (
              comments.map((c) => (
                <li key={c._id}>
                  <TaskCommentItem
                    comment={c}
                    currentUserId={currentUserId}
                    mentionUsers={mentionUsers}
                    onUpdate={onUpdateComment}
                    submittingEdit={submittingComment && editingCommentId === c._id}
                  />
                </li>
              ))
            )}
          </ul>
          {onShowOlderComments && (commentsTotal ?? 0) > comments.length && (
            <div className="mt-3 text-center">
              <button
                type="button"
                onClick={onShowOlderComments}
                disabled={loadingOlderComments}
                className="text-xs font-medium text-[color:var(--accent)] hover:underline disabled:opacity-50"
              >
                {loadingOlderComments ? 'Loading…' : `Show older comments (${(commentsTotal ?? 0) - comments.length} more)`}
              </button>
            </div>
          )}
        </div>
      )}
      {activeTab === 'history' && (
        <div className="px-4 py-4">
          <TaskHistoryStack issue={issue} />
        </div>
      )}
      {activeTab === 'time' && (canViewTime || canLogTime) && (
        <div className="px-4 py-4 space-y-4">
          {canLogTime && <WorkLogInput onAdd={onAddWorkLog} submitting={submittingWorkLog} />}
          {canViewTime || workLogs.length > 0 ? (
            <WorkLogList
              logs={workLogs}
              currentUserId={currentUserId}
              onDelete={onDeleteWorkLog}
            />
          ) : (
            <p className="type-meta">You don’t have access to time already logged on this issue.</p>
          )}
        </div>
      )}
    </section>
  );
}
