import type { CvMatch } from '../../lib/api';

/** "2 of 3 must-haves shown in the CV", for the candidate card (AUT-115). A count with its reasons, never a score. */
export function matchLine(m: CvMatch | null | undefined): string | null {
  if (!m?.mustHave?.length) return null;
  return `${m.mustHave.filter((x) => x.status === 'met').length} of ${m.mustHave.length} must-haves shown in the CV`;
}
