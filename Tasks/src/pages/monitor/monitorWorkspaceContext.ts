import { createContext, useContext } from 'react';
import { type MonitorApp, type MonitorEnvironment, type MonitorProjectRecord } from '../../lib/api';

export type MonitorFilters = {
  environmentId: string;
  appId: string;
  release: string;
  q: string;
  from: string;
  to: string;
};

export type Ctx = {
  projectId: string;
  project: MonitorProjectRecord | null;
  envs: MonitorEnvironment[];
  apps: MonitorApp[];
  filters: MonitorFilters;
  setFilters: (next: MonitorFilters) => void;
  loadSetup: () => void;
  qparams: Record<string, string | undefined>;
};

export const MonitorWorkspaceContext = createContext<Ctx | null>(null);

export function useMonitorWorkspace() {
  const ctx = useContext(MonitorWorkspaceContext);
  if (!ctx) throw new Error('useMonitorWorkspace must be used under MonitorWorkspace');
  return ctx;
}
