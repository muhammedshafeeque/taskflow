import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';

let enabledCache: Promise<boolean> | null = null;
let enabledFor = '';

/** Whether the search applies to this workspace (its company is in India). */
export function useHsnSacEnabled(): boolean {
  const { token, user } = useAuth();
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!token) return;
    const key = `${token}|${user?.activeOrganizationId ?? ''}`;
    if (!enabledCache || enabledFor !== key) {
      enabledFor = key;
      enabledCache = api.get<{ enabled: boolean }>('/billing/hsn-sac/search?q=', token).then((r) => !!(r.success && r.data?.enabled));
    }
    let live = true;
    void enabledCache.then((v) => live && setEnabled(v));
    return () => {
      live = false;
    };
  }, [token, user?.activeOrganizationId]);
  return enabled;
}
