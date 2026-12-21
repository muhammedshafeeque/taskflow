import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { reviewHelperApi, type ReviewDraft, type ReviewEvidencePack, type WordingFlag } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { FLAG_LABEL, packSummary } from '../../lib/reviewHelper';
import { GhostButton } from '../../components/moduleKit';
import { AiWhy } from '../../components/ai/AiSuggestion';

/** The facts of the period: work output only, with links. Shared by the reviewer's panel and the person's view. */
function EvidencePack({ pack }: { pack: ReviewEvidencePack }) {
  const w = pack.work;
  return (
    <div className="space-y-3 text-sm">
      <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1 text-xs">
        {packSummary(pack).map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-[color:var(--text-muted)]">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {w.issues.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs font-medium">Completed issues ({w.issues.length}{w.notShown ? `, ${w.notShown} more in projects you are not in` : ''})</summary>
          <ul className="mt-1 space-y-0.5 text-xs">
            {w.issues.map((i) => (
              <li key={i.ref}>
                <span className="text-[color:var(--text-muted)]">{i.ref}</span>{' '}
                <Link to={i.link} className="text-[color:var(--accent)] hover:underline">
                  {i.key}
                </Link>{' '}
                {i.title} · {i.type}, {i.size} · {i.completedOn}
                {i.onTime === false ? ' · after its due date' : i.onTime ? ' · on time' : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
      {w.releases.length > 0 && (
        <p className="text-xs">
          <b>Releases:</b> {w.releases.map((r) => `${r.ref} ${r.project} ${r.version} → ${r.environment} (${r.releasedOn}, ${r.issues} issue${r.issues === 1 ? '' : 's'})`).join('; ')}
        </p>
      )}
      {pack.support.comments.length > 0 && (
        <div className="text-xs">
          <b>What customers said</b>
          <ul className="mt-0.5 list-disc pl-5">
            {pack.support.comments.map((c) => (
              <li key={c.ref}>
                {c.ref} ({c.score}/5, {c.on}): “{c.comment}”
              </li>
            ))}
          </ul>
        </div>
      )}
      {pack.trainings.length > 0 && (
        <p className="text-xs">
          <b>Trainings completed:</b> {pack.trainings.map((t) => `${t.title} (${t.completedOn})`).join(', ')}
        </p>
      )}
      {pack.lastGoals.length > 0 && (
        <p className="text-xs">
          <b>Goals from {pack.lastGoals[0].cycle || 'the last review'}:</b> {pack.lastGoals.map((g) => `${g.ref} ${g.title}${g.comment ? ` (${g.comment})` : ''}`).join('; ')}
        </p>
      )}
      <p className="text-[11px] text-[color:var(--text-muted)]">Never used: {pack.neverUsed.join(', ')}. No recognition records exist yet.</p>
    </div>
  );
}

/**
 * For the reviewer (AUT-119): the evidence pack, an AI draft of strengths and growth areas to rewrite, and a wording
 * check of what they wrote. AI never suggests a rating.
 */
export function ReviewHelperPanel({ reviewId, answers, onUse, editable }: { reviewId: string; answers: string[]; onUse: (text: string) => void; editable: boolean }) {
  const { token } = useAuth();
  const [pack, setPack] = useState<ReviewEvidencePack | null>(null);
  const [aiOn, setAiOn] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<ReviewDraft | null>(null);
  const [draftText, setDraftText] = useState('');
  const [flags, setFlags] = useState<WordingFlag[] | null>(null);
  const [busy, setBusy] = useState('');
  useLoad(token ? reviewId : null, async (active) => {
    const r = await reviewHelperApi.evidence(reviewId, token!);
    if (!active()) return;
    if (!r.success || !r.data) return setError(r.message ?? 'Could not load the evidence');
    setPack(r.data.pack);
    setAiOn(r.data.aiAvailable);
  });
  const makeDraft = async () => {
    if (!token) return;
    setBusy('draft');
    const r = await reviewHelperApi.draft(reviewId, token);
    setBusy('');
    if (!r.success || !r.data) return setError(r.message ?? 'Could not draft');
    setDraft(r.data);
    setDraftText(r.data.text);
  };
  const check = async () => {
    if (!token) return;
    const text = answers.filter((a) => a?.trim()).join('\n\n');
    if (!text) return setError('Write your answers first, then check the wording.');
    setBusy('check');
    const r = await reviewHelperApi.wording(reviewId, text, token);
    setBusy('');
    if (!r.success || !r.data) return setError(r.message ?? 'Could not check');
    setError('');
    setFlags(r.data.flags);
  };
  if (error && !pack) return <p className="text-xs text-rose-500">{error}</p>;
  if (!pack) return <p className="text-xs text-[color:var(--text-muted)]">Loading the evidence…</p>;
  return (
    <section className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">
          Evidence · {pack.period.from} to {pack.period.to}
        </h3>
        <span className="text-[11px] text-[color:var(--text-muted)]">The person can see what you were shown.</span>
        {editable && (
          <div className="ml-auto flex gap-2">
            {aiOn && (
              <GhostButton disabled={busy !== ''} onClick={makeDraft}>
                {busy === 'draft' ? 'Drafting…' : '✨ Draft strengths and growth areas'}
              </GhostButton>
            )}
            <GhostButton disabled={busy !== ''} onClick={check}>
              {busy === 'check' ? 'Checking…' : 'Check wording'}
            </GhostButton>
          </div>
        )}
      </div>
      {error && <p className="text-xs text-rose-500">{error}</p>}
      <EvidencePack pack={pack} />
      {draft && (
        <div className="space-y-2 rounded-lg bg-[color:var(--bg-page)] p-3">
          <AiWhy ai={draft.ai} label={`✨ ${draft.note}`} />
          <textarea className="w-full rounded-md border border-[color:var(--border-subtle)] bg-transparent p-2 text-xs" rows={8} value={draftText} onChange={(e) => setDraftText(e.target.value)} />
          <GhostButton onClick={() => onUse(draftText)}>Add to my first answer</GhostButton>
        </div>
      )}
      {flags && (
        <div className="space-y-1 text-xs">
          {flags.length === 0 ? (
            <p className="text-emerald-600">No biased, vague or personal wording found.</p>
          ) : (
            flags.map((f, i) => (
              <div key={i} className="rounded-md bg-amber-500/10 p-2">
                <b>“{f.phrase}”</b> · {FLAG_LABEL[f.kind]}
                {f.source === 'ai' ? ' (AI)' : ''}: {f.why}
                <span className="block text-[color:var(--text-muted)]">Try: {f.suggestion}</span>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

/** For the person reviewed: the evidence their reviewer was shown, and whether AI drafted from it. */
export function EvidenceShownPanel({ reviewId }: { reviewId: string }) {
  const { token } = useAuth();
  const [data, setData] = useState<Awaited<ReturnType<typeof reviewHelperApi.shownToMe>>['data'] | null>(null);
  useLoad(token ? reviewId : null, async (active) => {
    const r = await reviewHelperApi.shownToMe(reviewId, token!);
    if (active() && r.success) setData(r.data ?? null);
  });
  if (!data) return null;
  return (
    <details className="rounded-xl border border-[color:var(--border-subtle)] p-4">
      <summary className="cursor-pointer text-sm font-semibold">What your reviewer was shown</summary>
      {!data.shown || !data.pack ? (
        <p className="mt-2 text-xs text-[color:var(--text-muted)]">Your reviewer has not opened the evidence for this review.</p>
      ) : (
        <div className="mt-2 space-y-2">
          <p className="text-[11px] text-[color:var(--text-muted)]">
            Opened by {data.openedBy.map((o) => o.name).join(', ')}. {data.aiDrafts ? `AI drafted from it ${data.aiDrafts} time(s); the reviewer writes and rates the review.` : 'No AI draft was made.'}
          </p>
          <EvidencePack pack={data.pack} />
        </div>
      )}
    </details>
  );
}
