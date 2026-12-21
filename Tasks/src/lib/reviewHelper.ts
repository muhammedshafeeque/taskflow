import type { ReviewEvidencePack, WordingFlag } from './api';

/** Review helper (AUT-119) display helpers. */
export const ratioText = (part: number, whole: number) => (whole ? `${part} of ${whole} (${Math.round((part / whole) * 100)}%)` : 'none had one');

export function packSummary(p: ReviewEvidencePack): Array<[string, string]> {
  const w = p.work;
  return [
    ['Issues completed', `${w.issuesCompleted}${Object.keys(w.byType).length ? ` (${Object.entries(w.byType).map(([t, n]) => `${n} ${t}`).join(', ')})` : ''}`],
    ['By size', `${w.bySize.small} small · ${w.bySize.medium} medium · ${w.bySize.large} large · ${w.bySize.unsized} unsized · ${w.storyPoints} points`],
    ['Done by the due date', ratioText(w.onTime.onTime, w.onTime.withDueDate)],
    ['Hours logged', String(w.hoursLogged)],
    ['Tickets resolved', `${p.support.resolved}, in time ${ratioText(p.support.resolvedInTime, p.support.withDueTime)}`],
    ['Customer ratings', p.support.ratings.count ? `${p.support.ratings.count}, average ${p.support.ratings.average} of 5` : 'none'],
  ];
}

export const FLAG_LABEL: Record<WordingFlag['kind'], string> = { biased: 'Possibly biased', personality: 'About personality', vague: 'Vague', unsupported: 'Needs an example', personal: 'Personal matter' };
