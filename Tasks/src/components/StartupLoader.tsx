import { useEffect, useState } from 'react';
import { ModuleLoader } from './loaders/ModuleLoader';

/** Seconds before the screen says startup is slow, and before it offers a retry (AUT-381). */
export const STARTUP_SLOW_MS = 6000;
export const STARTUP_STUCK_MS = 15000;

/**
 * The full-page screen while the app signs back in. It never stays silent: after a few seconds it says the
 * server is slow, and later that it can't be reached, with a Retry button (AUT-381).
 */
export function StartupLoader({ label, onRetry }: { label: string; onRetry?: () => void }) {
  const [stage, setStage] = useState<'loading' | 'slow' | 'stuck'>('loading');
  useEffect(() => {
    const slow = setTimeout(() => setStage('slow'), STARTUP_SLOW_MS);
    const stuck = setTimeout(() => setStage('stuck'), STARTUP_STUCK_MS);
    return () => {
      clearTimeout(slow);
      clearTimeout(stuck);
    };
  }, []);

  if (stage === 'stuck') {
    return (
      <div role="alert" className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[color:var(--bg-page)] px-6 text-center">
        <h1 className="text-lg font-semibold text-[color:var(--text-primary)]">Can’t reach the server</h1>
        <p className="max-w-sm text-[13px] text-[color:var(--text-muted)]">
          The server is taking too long to answer. It may be restarting. Check your connection and try again.
        </p>
        <button
          type="button"
          onClick={() => (onRetry ? onRetry() : window.location.reload())}
          className="mt-1 rounded-md bg-[color:var(--accent)] px-4 py-2 text-[13px] font-medium text-white"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[color:var(--bg-page)]">
      <ModuleLoader module="app" label={label} className="min-h-screen" />
      {stage === 'slow' && (
        <p role="status" className="-mt-24 text-center text-[12px] text-[color:var(--text-muted)]">
          This is taking longer than usual. The server may be slow.
        </p>
      )}
    </div>
  );
}
