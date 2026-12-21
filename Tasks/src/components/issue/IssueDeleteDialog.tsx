import { useState } from 'react';
import ConfirmModal from '../ConfirmModal';
import type { ApiResponse } from '../../lib/api';
import type { SubtaskChoice } from '../../lib/issueTrash';

/**
 * Delete confirmation for issues (AUT-121). Deleted issues go to the project trash. When subtasks would be left
 * without a parent, the server asks, and this asks the person: delete them too, or keep them and detach them.
 * Other refusals (such as approved or billed time) are shown here instead of failing silently.
 */
export default function IssueDeleteDialog({
  open,
  title,
  message,
  run,
  onDone,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  run: (subtasks?: SubtaskChoice) => Promise<ApiResponse<unknown>>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [subtasks, setSubtasks] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const close = () => {
    setSubtasks(null);
    setError('');
    onCancel();
  };
  const go = async (choice?: SubtaskChoice) => {
    if (busy) return;
    setBusy(true);
    const res = await run(choice);
    setBusy(false);
    const info = res.data as { code?: string; subtasks?: number } | undefined;
    if (res.success) {
      setSubtasks(null);
      setError('');
      onDone();
    } else if (info?.code === 'SUBTASKS_CHOICE') {
      setSubtasks(info.subtasks ?? 1);
    } else {
      setError(res.message ?? 'Could not delete');
    }
  };
  if (subtasks !== null) {
    return (
      <ConfirmModal
        open={open}
        title="What about the subtasks?"
        message={
          <div className="space-y-3">
            <p>
              {subtasks} subtask{subtasks === 1 ? '' : 's'} would be left without a parent.
            </p>
            <button type="button" className="w-full rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-left text-sm hover:bg-[color:var(--bg-hover)]" onClick={() => go('detach')}>
              <b>Keep them</b>, without a parent
            </button>
            {error && <p className="text-xs text-red-500">{error}</p>}
          </div>
        }
        confirmLabel="Delete them too"
        onConfirm={() => go('delete')}
        onCancel={close}
      />
    );
  }
  return (
    <ConfirmModal
      open={open}
      title={title}
      message={
        <div className="space-y-2">
          <p>{message}</p>
          <p className="text-xs">It moves to the project trash with its comments, time and attachments, and can be restored from there.</p>
          {error && <p className="text-xs text-red-500">{error}</p>}
        </div>
      }
      confirmLabel={busy ? 'Deleting…' : 'Move to trash'}
      onConfirm={() => go()}
      onCancel={close}
    />
  );
}
