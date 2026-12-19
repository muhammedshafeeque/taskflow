import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { aiApi, type AiIssueDraft, type AiNote, type SimilarIssue } from '../../lib/api';
import { AiSuggestion } from './AiSuggestion';
import { useAiFeature } from './aiStatus';

const btn =
  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-xs font-medium text-[color:var(--text-primary)] hover:bg-[color:var(--bg-surface)] disabled:opacity-50 transition';
const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4';
const copy = (text: string) => void navigator.clipboard?.writeText(text);
type Suggested = { text: string; ai: AiNote };

function SimilarList({ items, projectId }: { items: SimilarIssue[]; projectId: string }) {
  return (
    <ul className="space-y-1">
      {items.map((s) => (
        <li key={s._id} className="flex items-center justify-between gap-2 text-xs">
          <Link
            to={`/projects/${projectId}/issues/${encodeURIComponent(s.key ?? s._id)}`}
            className="min-w-0 truncate text-[color:var(--accent)] hover:underline"
          >
            {s.key ? `${s.key} · ` : ''}
            {s.title}
          </Link>
          <span className="shrink-0 text-[10px] text-[color:var(--text-muted)]">
            {s.status} · {Math.round(s.score * 100)}% match
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Issue page: AI summary on demand + "possibly related" issues (keyword match, no AI cost). */
export function IssueAiPanel({ issueId, projectId, token }: { issueId: string; projectId: string; token: string }) {
  const on = useAiFeature(token, 'issue_summary');
  const notesOn = useAiFeature(token, 'meeting_notes');
  const [summary, setSummary] = useState<Suggested | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [similar, setSimilar] = useState<SimilarIssue[]>([]);

  // Parent remounts this panel per issue (key={issueId}), so local state starts fresh.
  useEffect(() => {
    let alive = true;
    aiApi.similarToIssue(issueId, token).then((r) => alive && setSimilar(r.success && r.data ? r.data : []));
    return () => {
      alive = false;
    };
  }, [issueId, token]);

  async function summarize() {
    setLoading(true);
    setError('');
    const r = await aiApi.summarizeIssue(issueId, token);
    setLoading(false);
    if (r.success && r.data) setSummary({ text: r.data.summary, ai: r.data.ai });
    else setError(r.message ?? 'Summary failed');
  }

  if (!on && !notesOn && !similar.length) return null;

  return (
    <div className={`${card} space-y-3`}>
      {(on || notesOn) && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-[color:var(--text-primary)]">✨ AI</p>
            <div className="flex items-center gap-2">
              {notesOn && (
                <Link to={`/meetings?type=issue&id=${issueId}`} className={btn}>
                  Meeting notes
                </Link>
              )}
              {on && (
                <button type="button" className={btn} onClick={summarize} disabled={loading}>
                  {loading ? 'Summarizing…' : summary ? 'Refresh' : 'Summarize thread'}
                </button>
              )}
            </div>
          </div>
          {error && <p className="text-xs text-red-500">{error}</p>}
          {summary && <AiSuggestion key={summary.ai.id} {...summary} token={token} markdown acceptLabel="Copy" acceptedLabel="Copied" onAccept={copy} onDismiss={() => setSummary(null)} />}
        </div>
      )}
      {similar.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-[color:var(--text-primary)]">Possibly related or duplicate</p>
          <SimilarList items={similar} projectId={projectId} />
        </div>
      )}
    </div>
  );
}

/** Create-issue helper: turn rough notes into a structured draft, and warn about likely duplicates. */
export function IssueDraftHelper({
  projectId,
  token,
  currentTitle,
  onApply,
}: {
  projectId: string;
  token: string;
  currentTitle: string;
  onApply: (draft: AiIssueDraft) => void;
}) {
  const on = useAiFeature(token, 'issue_draft');
  const [draftReady, setDraftReady] = useState<AiIssueDraft | null>(null);
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dupes, setDupes] = useState<SimilarIssue[]>([]);

  const checkDupes = Boolean(projectId) && currentTitle.trim().length >= 8;
  useEffect(() => {
    if (!checkDupes) return;
    const t = setTimeout(() => {
      aiApi.similarToText(projectId, currentTitle, token).then((r) => setDupes(r.success && r.data ? r.data : []));
    }, 500);
    return () => clearTimeout(t);
  }, [checkDupes, projectId, currentTitle, token]);
  const visibleDupes = checkDupes ? dupes : [];

  async function draft() {
    setLoading(true);
    setError('');
    const r = await aiApi.draftIssue(projectId, notes, token);
    setLoading(false);
    if (r.success && r.data) {
      setDraftReady(r.data);
      setOpen(false);
    } else setError(r.message ?? 'Draft failed');
  }

  return (
    <div className="space-y-2">
      {visibleDupes.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-2.5 space-y-1">
          <p className="text-[11px] font-semibold text-amber-600">Similar issues already exist</p>
          <SimilarList items={visibleDupes} projectId={projectId} />
        </div>
      )}
      {on && draftReady && (
        <AiSuggestion
          key={draftReady.ai.id}
          heading={`${draftReady.title} (${draftReady.type}, ${draftReady.priority})`}
          text={draftReady.description}
          ai={draftReady.ai}
          token={token}
          markdown
          acceptLabel="Fill the form"
          onAccept={(description) => {
            onApply({ ...draftReady, description });
            setDraftReady(null);
            setNotes('');
          }}
          onDismiss={() => setDraftReady(null)}
        />
      )}
      {on && !draftReady &&
        (open ? (
          <div className="rounded-lg border border-[color:var(--accent)]/40 p-2.5 space-y-2">
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={4}
              placeholder="Paste a customer message, Slack thread or rough notes — AI fills in title, description, type, priority and checklist."
              className="w-full rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-2 text-xs"
            />
            {error && <p className="text-xs text-red-500">{error}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} onClick={() => setOpen(false)}>
                Cancel
              </button>
              <button type="button" className={btn} onClick={draft} disabled={loading || !notes.trim()}>
                {loading ? 'Drafting…' : 'Draft'}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className={btn} onClick={() => setOpen(true)}>
            ✨ Draft with AI
          </button>
        ))}
    </div>
  );
}

/** Service desk: draft the next customer reply from the thread + knowledge base. */
export function TicketReplySuggest({ ticketId, token, onUse }: { ticketId: string; token: string; onUse: (text: string) => void }) {
  const on = useAiFeature(token, 'ticket_reply');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reply, setReply] = useState<Suggested | null>(null);

  if (!on) return null;

  async function suggest() {
    setLoading(true);
    setError('');
    const r = await aiApi.suggestTicketReply(ticketId, token);
    setLoading(false);
    if (r.success && r.data) {
      setReply({ text: r.data.reply, ai: r.data.ai });
    } else setError(r.message ?? 'Suggestion failed');
  }

  return (
    <div className="space-y-2">
      <button type="button" className={btn} onClick={suggest} disabled={loading}>
        {loading ? 'Drafting…' : '✨ Suggest reply'}
      </button>
      {error && <p className="text-xs text-red-500">{error}</p>}
      {reply && (
        <AiSuggestion
          key={reply.ai.id}
          {...reply}
          token={token}
          acceptLabel="Use this reply"
          onAccept={(text) => {
            onUse(text);
            setReply(null);
          }}
          onDismiss={() => setReply(null)}
        />
      )}
    </div>
  );
}

/** Sprint report: draft a retrospective from what was completed and carried over. */
export function SprintRetroPanel({ sprintId, token }: { sprintId: string; token: string }) {
  const on = useAiFeature(token, 'sprint_retro');
  const [retro, setRetro] = useState<Suggested | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  if (!on) return null;

  async function run() {
    setLoading(true);
    setError('');
    const r = await aiApi.sprintRetro(sprintId, token);
    setLoading(false);
    if (r.success && r.data) setRetro({ text: r.data.retro, ai: r.data.ai });
    else setError(r.message ?? 'Retro failed');
  }

  return (
    <div className={`${card} space-y-3`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-[color:var(--text-primary)]">✨ Retrospective draft</p>
        <button type="button" className={btn} onClick={run} disabled={loading}>
          {loading ? 'Drafting…' : retro ? 'Regenerate' : 'Draft retro'}
        </button>
      </div>
      {error && <p className="text-xs text-red-500">{error}</p>}
      {retro ? (
        <AiSuggestion key={retro.ai.id} {...retro} token={token} markdown acceptLabel="Copy" acceptedLabel="Copied" onAccept={copy} onDismiss={() => setRetro(null)} />
      ) : (
        <p className="text-xs text-[color:var(--text-muted)]">Generates went-well / didn't / actions from this sprint's completed and carried-over work.</p>
      )}
    </div>
  );
}
