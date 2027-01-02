import { Suspense, type ReactNode } from 'react';

/** What shows while a screen's code loads (AUT-418): a small, quiet line in the page area, not a blank page. */
export function PageLoading({ full = false }: { full?: boolean }) {
  return (
    <div role="status" aria-live="polite" className={`flex items-center justify-center gap-2 text-[12px] text-[color:var(--text-muted)] ${full ? 'min-h-screen' : 'min-h-[40vh]'}`}>
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[color:var(--border-subtle)] border-t-[color:var(--accent)]" aria-hidden />
      Loading…
    </div>
  );
}

/** Wrap a layout's page area, so the sidebar and header stay while the next screen loads. */
export default function PageSuspense({ children, full = false }: { children: ReactNode; full?: boolean }) {
  return <Suspense fallback={<PageLoading full={full} />}>{children}</Suspense>;
}
