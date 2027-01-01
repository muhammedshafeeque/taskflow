import type { AgeingBucket } from '../../lib/api';

export const AGEING_LABELS: Record<AgeingBucket, string> = {
  current: 'Not yet due',
  d1_30: '1 to 30 days',
  d31_60: '31 to 60 days',
  d61_90: '61 to 90 days',
  d90_plus: 'Over 90 days',
};
