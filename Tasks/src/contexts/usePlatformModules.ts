import { createContext, useContext } from 'react';
import { isModuleEnabled, type EnabledModulesMap, type ModuleId } from '../utils/moduleAccess';

export interface PlatformModulesContextValue {
  enabledModules: EnabledModulesMap | null;
  loading: boolean;
  refresh: () => Promise<void>;
  isEnabled: (moduleId: ModuleId) => boolean;
}

export const PlatformModulesContext = createContext<PlatformModulesContextValue | null>(null);

export function usePlatformModules() {
  const ctx = useContext(PlatformModulesContext);
  if (!ctx) {
    return {
      enabledModules: null as EnabledModulesMap | null,
      loading: false,
      refresh: async () => undefined,
      isEnabled: (moduleId: ModuleId) => isModuleEnabled(moduleId, null),
    };
  }
  return ctx;
}
