import { useAsk } from './useAsk';
import { APP_NAME } from '../../brand';

/** Example questions on a dashboard (AUT-104): one click asks. Shows nothing when asking is off or none fit. */
export function AskStarters({ module, limit = 3 }: { module?: string; limit?: number }) {
  const { starters, ask, asking, error } = useAsk();
  const shown = starters.filter((s) => !module || s.module === module).slice(0, limit);
  if (!shown.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="font-semibold text-[color:var(--accent)]">Ask {APP_NAME}</span>
      {shown.map((s) => (
        <button
          key={s.text}
          type="button"
          disabled={asking}
          onClick={() => void ask(s.text)}
          className="rounded-full border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-1.5 text-left transition hover:border-[color:var(--accent)]/40 disabled:opacity-50"
        >
          {s.text}
        </button>
      ))}
      {error && <span role="alert" className="text-rose-500">{error}</span>}
    </div>
  );
}
