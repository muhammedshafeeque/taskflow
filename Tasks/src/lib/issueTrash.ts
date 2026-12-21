/** Issue trash (AUT-121). */
export type SubtaskChoice = 'delete' | 'detach';
export type TrashEntry = {
  id: string;
  issueId: string;
  key: string;
  title: string;
  issues: number;
  detached: number;
  counts: Partial<Record<'issues' | 'comments' | 'workLogs' | 'links' | 'watchers' | 'attachments' | 'history' | 'stageEstimates', number>>;
  deletedBy: string;
  deletedAt: string;
  purgeAt: string;
};

const LABELS: Record<string, [string, string]> = { comments: ['comment', 'comments'], workLogs: ['time entry', 'time entries'], attachments: ['attachment', 'attachments'], links: ['link', 'links'] };

/** "2 subtasks, 3 comments, 1 time entry" */
export function trashContents(t: TrashEntry): string {
  const parts = [] as string[];
  if (t.issues > 1) parts.push(`${t.issues - 1} subtask${t.issues === 2 ? '' : 's'}`);
  for (const [k, [one, many]] of Object.entries(LABELS)) {
    const n = t.counts[k as keyof TrashEntry['counts']] ?? 0;
    if (n) parts.push(`${n} ${n === 1 ? one : many}`);
  }
  return parts.join(', ') || 'Nothing attached';
}
