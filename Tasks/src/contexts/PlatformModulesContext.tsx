import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { coreApi } from '../lib/api';
import { useAuth } from './useAuth';
import {
  isModuleEnabled,
  type EnabledModulesMap,
  type ModuleId,
} from '../utils/moduleAccess';
import { PlatformModulesContext } from './usePlatformModules';

export function PlatformModulesProvider({ children }: { children: ReactNode }) {
  const { token } = useAuth();
  const [enabledModules, setEnabledModules] = useState<EnabledModulesMap | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!token) {
      setEnabledModules(null);
      return;
    }
    setLoading(true);
    try {
      const res = await coreApi.getModules(token);
      if (res.success && res.data) {
        setEnabledModules(res.data as EnabledModulesMap);
      }
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const isEnabled = useCallback(
    (moduleId: ModuleId) => isModuleEnabled(moduleId, enabledModules),
    [enabledModules]
  );

  const value = useMemo(
    () => ({ enabledModules, loading, refresh, isEnabled }),
    [enabledModules, loading, refresh, isEnabled]
  );

  return (
    <PlatformModulesContext.Provider value={value}>{children}</PlatformModulesContext.Provider>
  );
}

