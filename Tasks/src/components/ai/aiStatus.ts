import { useState } from 'react';
import { aiApi, type AiFeature, type AiStatus } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

let cache: { token: string; status: Promise<AiStatus | null> } | null = null;
/** After the settings changed, or someone else signed in. */
export const forgetAiStatus = () => {
  cache = null;
};

/** What this person can use. Fetched once per page load and sign-in. */
export function useAiStatus(token: string | null | undefined): AiStatus | null {
  const [status, setStatus] = useState<AiStatus | null>(null);
  useLoad(token ?? null, async (active) => {
    if (cache?.token !== token) {
      cache = { token: token!, status: aiApi.status(token!).then((r) => (r.success && r.data ? r.data : null)) };
      // A failed request is tried again next time.
      void cache.status.then((s) => s ?? forgetAiStatus());
    }
    const s = await cache!.status;
    if (active()) setStatus(s);
  });
  return status;
}

export const useAiFeature = (token: string | null | undefined, feature: AiFeature): boolean => useAiStatus(token)?.features[feature] === null;

const HELD_BACK: Record<string, string> = { pay: 'pay', bank: 'bank details', id: 'ID numbers', health: 'health and leave reasons', grievance: 'warnings and grievances', contact: 'contact details', custom: 'fields your workspace added' };
/** "2 contact details, 1 pay", or nothing when nothing was held back. */
export const heldBack = (masked: Record<string, number>): string => Object.entries(masked).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${HELD_BACK[k] ?? k}`).join(', ');
