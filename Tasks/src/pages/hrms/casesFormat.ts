import type { GrievanceStatus, WarningStatus } from '../../lib/api';

/** Labels for warnings and grievances (AUT-65). */

type Tone = 'red' | 'amber' | 'blue' | 'slate' | 'green';

export const WARNING_STATUS: Record<WarningStatus, { label: string; tone: Tone }> = {
  issued: { label: 'awaiting acknowledgement', tone: 'amber' },
  acknowledged: { label: 'acknowledged', tone: 'blue' },
  withdrawn: { label: 'withdrawn', tone: 'slate' },
};

export const GRIEVANCE_STATUS: Record<GrievanceStatus, { label: string; tone: Tone }> = {
  open: { label: 'open', tone: 'amber' },
  investigating: { label: 'being looked into', tone: 'blue' },
  resolved: { label: 'resolved', tone: 'green' },
  closed: { label: 'closed', tone: 'slate' },
  withdrawn: { label: 'withdrawn', tone: 'slate' },
};

/** Where a grievance can go next, for someone handling it. */
export function nextGrievanceStatuses(status: GrievanceStatus): GrievanceStatus[] {
  if (status === 'open') return ['investigating', 'resolved', 'closed'];
  if (status === 'investigating') return ['resolved', 'closed'];
  if (status === 'resolved' || status === 'closed') return ['open'];
  return [];
}

/** "Hal, Mia" / "nobody named". */
export const aboutText = (about: Array<{ name: string }>) => (about.length ? about.map((a) => a.name).join(', ') : 'nobody named');
