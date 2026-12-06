/** Strip legacy "set to status" line from stored release notes for display */
export function sanitizeReleaseNotesForDisplay(notes: string): string {
  if (!notes || typeof notes !== 'string') return '';
  return notes
    .replace(/\*?Issues in this release have been set to status:[^\n]*\n?/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Atrium issue keys: e.g. PROJ-42 or PROJ-a3f2b1 (project key + numeric suffix or last 6 of ObjectId hex).
 */
export const ISSUE_KEY_TOKEN_RE = /^[A-Za-z][A-Za-z0-9]{0,20}-(?:\d+|[a-fA-F0-9]{6})$/;

export function isIssueKeyToken(s: string): boolean {
  return ISSUE_KEY_TOKEN_RE.test(s.trim());
}
