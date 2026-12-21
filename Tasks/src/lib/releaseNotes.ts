import type { ReleaseNoteView } from './api';

/** Release notes (AUT-118) helpers. */
export type NoteAudience = 'customer' | 'support' | 'internal';

/** Reporters are told by default only when the notes are for the last environment (production). */
export function isLastEnvironment(environments: Array<{ id: string; order: number }>, environmentId: string | null): boolean {
  if (!environmentId) return true;
  const sorted = [...environments].sort((a, b) => a.order - b.order);
  return sorted.at(-1)?.id === environmentId;
}

export const noteKey = (environmentId: string | null) => environmentId ?? '__before';

export function noteFor(rows: ReleaseNoteView[], environmentId: string | null): ReleaseNoteView | undefined {
  return rows.find((r) => (r.environmentId ?? null) === environmentId);
}
