import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AskAnswerView } from '../components/ask/AskAnswerView';
import { useAsk } from '../components/ask/useAsk';
import { GhostButton, PrimaryButton, SectionPage, TextInput } from '../components/moduleKit';
import { useAuth } from '../contexts/useAuth';
import { askApi, type AskAction, type AskListItem, type AskQuestion } from '../lib/api';
import { formatDateTimeDDMMYYYY } from '../lib/dateFormat';
import { useLoad } from '../lib/useLoad';
import { APP_NAME } from '../brand';

const POLL_MS = 1500;

/** Ask Atrium (AUT-104): ask in plain words, read the answer with its sources, and find earlier questions and saved views. */
export default function AskPage() {
  const { id } = useParams<{ id: string }>();
  const { loaded, enabled, starters, ask, asking, error } = useAsk();
  return (
    <SectionPage title={`Ask ${APP_NAME}`} subtitle="Ask about deals, projects, people, invoices or tickets. Answers use only what you can open, and link to where they came from.">
      {loaded && !enabled && <p className="text-sm text-[color:var(--text-muted)]">Ask {APP_NAME} is turned off in this workspace. An admin can turn it on in Core, Ask {APP_NAME}.</p>}
      <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
        <div className="min-w-0 space-y-5">
          {enabled && !id && (
            <>
              <QuestionBox label="Your question" placeholder="Which customers owe us the most?" busy={asking} onAsk={(text) => ask(text)} />
              <div className="flex flex-wrap gap-2 text-xs">
                {starters.map((s) => (
                  <button key={s.text} type="button" disabled={asking} onClick={() => void ask(s.text)} className="rounded-full border border-[color:var(--border-subtle)] px-3 py-1.5 text-left hover:border-[color:var(--accent)]/40 disabled:opacity-50">
                    {s.text}
                  </button>
                ))}
              </div>
            </>
          )}
          {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
          {id && <Question key={id} id={id} enabled={enabled} asking={asking} onAsk={(text) => ask(text, id)} />}
        </div>
        <History current={id} />
      </div>
    </SectionPage>
  );
}

function QuestionBox({ label, placeholder, busy, onAsk }: { label: string; placeholder: string; busy: boolean; onAsk: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await onAsk(text)) setText('');
  };
  return (
    <form onSubmit={submit} className="flex gap-2">
      <TextInput aria-label={label} placeholder={placeholder} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} />
      <PrimaryButton type="submit" disabled={busy || !text.trim()}>{busy ? 'Asking…' : 'Ask'}</PrimaryButton>
    </form>
  );
}

function Question({ id, enabled, asking, onAsk }: { id: string; enabled: boolean; asking: boolean; onAsk: (text: string) => Promise<boolean> }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const [q, setQ] = useState<AskQuestion | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const { reload } = useLoad(token ? id : null, async (active) => {
    const r = await askApi.get(id, token!);
    if (!active()) return;
    if (r.success && r.data) setQ(r.data);
    else setError(r.message ?? 'Could not load this question');
  });
  // A new object arrives with every check, so this repeats until the answer is there.
  useEffect(() => {
    if (q?.status !== 'running') return;
    const t = setTimeout(reload, POLL_MS);
    return () => clearTimeout(t);
  }, [q, reload]);

  const act = async (run: () => Promise<{ success: boolean; message?: string; data?: AskQuestion | null }>) => {
    setBusy(true);
    setError('');
    const r = await run();
    setBusy(false);
    if (r.success && r.data) setQ(r.data);
    else setError(r.message ?? 'That did not work');
    return r.success;
  };
  const remove = async () => {
    const r = await askApi.remove(id, token!);
    if (r.success) navigate('/ask');
    else setError(r.message ?? 'Could not delete it');
  };

  if (!q) return error ? <p role="alert" className="text-sm text-rose-500">{error}</p> : <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;
  const running = q.status === 'running';
  return (
    <div className="space-y-5">
      <div className="space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
        <AskAnswerView q={q} busy={busy || asking} onDecide={(a: AskAction, d) => void act(() => askApi.decide(id, a.id, d, token!))} onAsk={(text) => void onAsk(text)} />
        {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
        {!running && (
          <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--border-subtle)] pt-4">
            {enabled && <GhostButton disabled={busy} onClick={() => void act(() => askApi.again(id, token!))}>Ask again</GhostButton>}
            {naming !== null ? (
              <form
                className="flex gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (await act(() => askApi.save(id, naming, token!))) setNaming(null);
                }}
              >
                <TextInput aria-label="Name of the saved view" autoFocus maxLength={100} value={naming} onChange={(e) => setNaming(e.target.value)} />
                <PrimaryButton type="submit" disabled={busy || !naming.trim()}>Save</PrimaryButton>
              </form>
            ) : q.savedAs ? (
              <GhostButton disabled={busy} onClick={() => void act(() => askApi.save(id, null, token!))}>Remove from saved views</GhostButton>
            ) : (
              <GhostButton disabled={busy} onClick={() => setNaming(q.question.slice(0, 100))}>Save as view</GhostButton>
            )}
            {enabled && q.answer && !q.actions.length && <GhostButton disabled={asking} onClick={() => void onAsk('Make a task for this')}>Make a task for this</GhostButton>}
            <GhostButton disabled={busy} onClick={() => void remove()}>Delete</GhostButton>
            {q.answeredAt && <span className="ml-auto text-xs text-[color:var(--text-muted)]">As of {formatDateTimeDDMMYYYY(q.answeredAt)}</span>}
          </div>
        )}
      </div>
      {enabled && !running && <QuestionBox label="Follow-up question" placeholder="Ask a follow-up" busy={asking} onAsk={onAsk} />}
    </div>
  );
}

function History({ current }: { current?: string }) {
  const { token } = useAuth();
  const [lists, setLists] = useState<{ saved: AskListItem[]; recent: AskListItem[] } | null>(null);
  useLoad(token ? `${token}|${current ?? ''}` : null, async (active) => {
    const r = await askApi.list(token!);
    if (active() && r.success) setLists(r.data ?? null);
  });
  const section = (title: string, items: AskListItem[]) =>
    items.length > 0 && (
      <section>
        <h3 className="mb-1 text-xs font-semibold text-[color:var(--text-muted)]">{title}</h3>
        <ul className="space-y-0.5">
          {items.map((x) => (
            <li key={x.id}>
              <Link to={`/ask/${x.id}`} aria-current={x.id === current ? 'page' : undefined} title={x.question} className={`block truncate rounded-lg px-2 py-1.5 text-sm hover:bg-[color:var(--bg-elevated)] ${x.id === current ? 'bg-[color:var(--bg-elevated)] font-medium' : ''}`}>
                {x.savedAs ?? x.question}
              </Link>
            </li>
          ))}
        </ul>
      </section>
    );
  return (
    <aside className="min-w-0 space-y-5">
      {current && <Link to="/ask" className="text-sm text-[color:var(--accent)] hover:underline">New question</Link>}
      {lists && section('Saved views', lists.saved)}
      {lists && section('Earlier questions', lists.recent)}
    </aside>
  );
}
