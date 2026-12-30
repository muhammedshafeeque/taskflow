import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { aiApi, recruitingCopilotApi, type AiNote, type CvMatch, type CvMatchItem, type FeedbackForm, type KitQuestion, type RecruitingAiUse } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { AiWhy } from '../../components/ai/AiSuggestion';
import { useAiFeature } from '../../components/ai/aiStatus';
import { Field, GhostButton, Modal, PrimaryButton, Select, TextArea, TextInput } from '../../components/moduleKit';

/**
 * Recruiting copilot (AUT-115). Every piece is a suggestion the recruiter or interviewer checks: nothing here moves,
 * rejects or ranks a candidate, and the AI never sees who the candidate is.
 */
type Row = Record<string, unknown>;
const NEVER_DECIDES = 'An aid to read the CV. It never decides: you review every candidate.';

const STATUS: Record<CvMatchItem['status'], { icon: string; label: string; cls: string }> = {
  met: { icon: '✓', label: 'shown', cls: 'text-emerald-600 dark:text-emerald-400' },
  partly: { icon: '◐', label: 'partly', cls: 'text-amber-600 dark:text-amber-400' },
  unclear: { icon: '?', label: 'no clear evidence', cls: 'text-[color:var(--text-muted)]' },
  missing: { icon: '✕', label: 'not in the CV', cls: 'text-rose-600 dark:text-rose-400' },
};

function MatchItems({ title, items }: { title: string; items: CvMatchItem[] }) {
  if (!items.length) return null;
  return (
    <div className="space-y-1">
      <p className="text-xs font-semibold">{title}</p>
      <ul className="space-y-1">
        {items.map((i) => (
          <li key={i.skill} className="text-xs">
            <span className={STATUS[i.status].cls}>{STATUS[i.status].icon} {i.skill}: {STATUS[i.status].label}</span>
            {i.evidence.map((e) => (
              <div key={e.quote} className="ml-4 text-[color:var(--text-muted)]">“{e.quote}” <span className="whitespace-nowrap">({e.from === e.to ? `line ${e.from}` : `lines ${e.from}-${e.to}`})</span></div>
            ))}
            {i.note && i.status !== 'met' && <div className="ml-4 text-[color:var(--text-muted)]">{i.note}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** In the candidate window: the CV as text, the comparison with the job, and the record of AI use. */
export function CandidateCopilot({ candidate, manage, onCvText }: { candidate: Row; manage: boolean; onCvText: (text: string) => void }) {
  const { token } = useAuth();
  const aiOn = useAiFeature(token, 'recruiting_copilot');
  const id = String(candidate._id ?? '');
  const [cv, setCv] = useState<string | null>(null);
  const [match, setMatch] = useState<(CvMatch & { removed?: string[]; ai?: AiNote }) | null>((candidate.aiMatch as CvMatch) ?? null);
  const [uses, setUses] = useState<RecruitingAiUse[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [cvFileName, setCvFileName] = useState(String(candidate.cvFileName ?? ''));
  const [attaching, setAttaching] = useState(false);
  const [attachNote, setAttachNote] = useState('');

  useLoad(token && id && manage ? id : null, async (active) => {
    const [c, u] = await Promise.all([recruitingCopilotApi.cv(id, token!), recruitingCopilotApi.aiUse(id, token!)]);
    if (!active()) return;
    if (c.success && c.data) setCv(c.data.cvText);
    if (u.success && u.data) setUses(u.data);
  });

  if (!manage || !id) return null;

  const compare = async () => {
    setBusy(true);
    setError('');
    const r = await recruitingCopilotApi.match(id, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not compare the CV');
    setMatch(r.data);
    const u = await recruitingCopilotApi.aiUse(id, token!);
    if (u.success && u.data) setUses(u.data);
  };

  /** A CV file (AUT-287): saved straight away, and its text replaces the CV text when it can be read. */
  const attach = async (file: File | undefined) => {
    if (!file) return;
    setAttaching(true);
    setError('');
    setAttachNote('');
    const r = await recruitingCopilotApi.attachCv(id, file, token!);
    setAttaching(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not attach the CV');
    setCvFileName(r.data.cvFileName);
    setCv(r.data.cvText);
    onCvText(r.data.cvText);
    setAttachNote(r.data.textRead ? 'CV attached. Its text is below.' : 'CV attached, but no text could be read from it (it may be a scanned image). Paste the text below to compare it.');
  };

  const openCv = async () => {
    const r = await recruitingCopilotApi.openCv(id, token!);
    if (!r.success) setError(r.message ?? 'Could not open the CV');
  };

  return (
    <div className="space-y-3 rounded-xl border border-[color:var(--border-subtle)] p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {cvFileName ? (
          <button type="button" className="text-[color:var(--accent)] underline" onClick={() => void openCv()}>CV file: {cvFileName}</button>
        ) : (
          <span className="text-[color:var(--text-muted)]">No CV file yet.</span>
        )}
        <label className={`relative cursor-pointer rounded-lg border border-[color:var(--border-subtle)] px-2 py-1 ${attaching ? 'opacity-50 pointer-events-none' : ''}`}>
          {attaching ? 'Reading the CV…' : cvFileName ? 'Replace CV file' : 'Attach CV file'}
          <input
            type="file"
            accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            aria-label="CV file (PDF or Word)"
            className="sr-only"
            disabled={attaching}
            onChange={(e) => { void attach(e.target.files?.[0]); e.target.value = ''; }}
          />
        </label>
        <span className="text-[color:var(--text-muted)]">PDF or Word (.docx)</span>
      </div>
      {attachNote && <p className="text-xs text-[color:var(--text-muted)]" role="status">{attachNote}</p>}
      <Field label="CV as text (read from the CV file, or pasted)">
        <TextArea rows={5} value={cv ?? ''} onChange={(e) => { setCv(e.target.value); onCvText(e.target.value); }} placeholder="Attach the CV file above, or paste the CV here and save, to compare it with the job's skills." />
      </Field>
      {aiOn && (
        <div className="flex flex-wrap items-center gap-2">
          <GhostButton type="button" disabled={busy} onClick={() => void compare()}>{busy ? 'Comparing…' : match ? 'Compare again' : 'Compare CV with the job'}</GhostButton>
          <span className="text-[11px] text-[color:var(--text-muted)]">Save the CV first. {NEVER_DECIDES}</span>
        </div>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
      {match && (
        <div className="space-y-2 rounded-lg bg-[color:var(--accent)]/5 p-2" aria-label="CV match">
          {match.summary && <p className="text-xs">{match.summary}</p>}
          <MatchItems title="Must-have skills" items={match.mustHave ?? []} />
          <MatchItems title="Nice to have" items={match.niceToHave ?? []} />
          {match.removed?.length ? <p className="text-[11px] text-[color:var(--text-muted)]">Not shown to the AI: {match.removed.join(', ')}.</p> : null}
          {match.ai && <AiWhy ai={match.ai} />}
        </div>
      )}
      {uses.length > 0 && (
        <details className="text-[11px] text-[color:var(--text-muted)]">
          <summary className="cursor-pointer">AI used for this candidate ({uses.length})</summary>
          <ul className="mt-1 space-y-0.5">{uses.map((u, i) => <li key={i}>{new Date(u.at).toLocaleString()}: {u.what} by {u.by}{u.removed.length ? ` (held back: ${u.removed.join(', ')})` : ''}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

const RECS: Array<[FeedbackForm['recommendation'], string]> = [['strong_yes', 'Strong yes'], ['yes', 'Yes'], ['no', 'No'], ['strong_no', 'Strong no']];
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

/** The interviewer's recommendation form, filled in by hand or drafted from their notes, and confirmed by them. */
export function InterviewFeedbackModal({ candidateId, interview, onClose, onSaved }: { candidateId: string; interview: Row; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const aiOn = useAiFeature(token, 'recruiting_copilot');
  const [notes, setNotes] = useState('');
  const [form, setForm] = useState({ strengths: ((interview.strengths as string[]) ?? []).join('\n'), concerns: ((interview.concerns as string[]) ?? []).join('\n'), recommendation: (interview.recommendation as string) ?? '', rating: interview.rating ? String(interview.rating) : '', feedback: String(interview.feedback ?? '') });
  const [ai, setAi] = useState<AiNote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const draft = async () => {
    setBusy(true);
    setError('');
    const r = await recruitingCopilotApi.feedbackDraft(candidateId, String(interview._id), notes, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not read the notes');
    setForm({ strengths: r.data.strengths.join('\n'), concerns: r.data.concerns.join('\n'), recommendation: r.data.recommendation ?? '', rating: r.data.rating ? String(r.data.rating) : '', feedback: r.data.feedback });
    setAi(r.data.ai);
  };

  const confirm = async () => {
    setBusy(true);
    const body = { strengths: lines(form.strengths), concerns: lines(form.concerns), recommendation: (form.recommendation || null) as FeedbackForm['recommendation'], rating: form.rating ? Number(form.rating) : null, feedback: form.feedback, aiAssisted: Boolean(ai) };
    const r = await recruitingCopilotApi.confirmFeedback(candidateId, String(interview._id), body, token!);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the feedback');
    if (ai) void aiApi.outcome(ai.id, 'edited', token!);
    onSaved();
  };

  return (
    <Modal title="Interview feedback" onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={busy || !form.recommendation} onClick={() => void confirm()}>Confirm feedback</PrimaryButton></>}>
      {aiOn && (
        <div className="space-y-2">
          <Field label="Your notes"><TextArea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Rough notes from the interview" /></Field>
          <GhostButton type="button" disabled={busy || !notes.trim()} onClick={() => void draft()}>{busy ? 'Drafting…' : 'Fill the form from my notes'}</GhostButton>
          <p className="text-[11px] text-[color:var(--text-muted)]">The candidate's name and personal details are taken out before the AI reads your notes. Check the form: it is saved only when you confirm.</p>
        </div>
      )}
      <Field label="Strengths (one per line)"><TextArea rows={3} value={form.strengths} onChange={(e) => setForm({ ...form, strengths: e.target.value })} /></Field>
      <Field label="Concerns (one per line)"><TextArea rows={3} value={form.concerns} onChange={(e) => setForm({ ...form, concerns: e.target.value })} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Recommendation">
          <Select value={form.recommendation} onChange={(e) => setForm({ ...form, recommendation: e.target.value })}>
            <option value="">Choose…</option>
            {RECS.map(([v, l]) => <option key={v} value={v ?? ''}>{l}</option>)}
          </Select>
        </Field>
        <Field label="Rating (1-5)"><TextInput type="number" min={1} max={5} value={form.rating} onChange={(e) => setForm({ ...form, rating: e.target.value })} /></Field>
      </div>
      <Field label="Summary"><TextArea rows={3} value={form.feedback} onChange={(e) => setForm({ ...form, feedback: e.target.value })} /></Field>
      {ai && <AiWhy ai={ai} label="Drafted with AI." />}
      {error && <p className="text-xs text-red-500">{error}</p>}
    </Modal>
  );
}

/** Interview questions per stage, drafted for the job's skills and level, edited and saved by a recruiter. */
export function InterviewKitsModal({ job, onClose, onSaved }: { job: Row; onClose: () => void; onSaved: () => void }) {
  const { token } = useAuth();
  const aiOn = useAiFeature(token, 'recruiting_copilot');
  const stages = (job.stages as string[]) ?? [];
  const saved = (job.interviewKits as Array<{ stage: string; questions: KitQuestion[] }>) ?? [];
  const [stage, setStage] = useState(stages[1] ?? stages[0] ?? '');
  const [questions, setQuestions] = useState<KitQuestion[]>(saved.find((k) => k.stage === stage)?.questions ?? []);
  const [ai, setAi] = useState<AiNote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const pick = (s: string) => {
    setStage(s);
    setQuestions(saved.find((k) => k.stage === s)?.questions ?? []);
    setAi(null);
  };
  const draft = async () => {
    setBusy(true);
    setError('');
    const r = await recruitingCopilotApi.kit(String(job._id), stage, token!);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not draft the kit');
    setQuestions(r.data.questions);
    setAi(r.data.ai);
  };
  const save = async () => {
    setBusy(true);
    const r = await recruitingCopilotApi.saveKit(String(job._id), stage, questions.filter((q) => q.question.trim()), token!);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save the kit');
    if (ai) void aiApi.outcome(ai.id, 'accepted', token!);
    onSaved();
  };
  const edit = (i: number, patch: Partial<KitQuestion>) => setQuestions(questions.map((q, j) => (j === i ? { ...q, ...patch } : q)));

  return (
    <Modal title={`Interview kits: ${String(job.title)}`} wide onClose={onClose} footer={<><GhostButton onClick={onClose}>Close</GhostButton><PrimaryButton disabled={busy || !stage} onClick={() => void save()}>Save kit for {stage}</PrimaryButton></>}>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Stage">
          <Select value={stage} onChange={(e) => pick(e.target.value)}>{stages.map((s) => <option key={s}>{s}{saved.some((k) => k.stage === s) ? ' ✓' : ''}</option>)}</Select>
        </Field>
        {aiOn && <GhostButton type="button" disabled={busy || !stage} onClick={() => void draft()}>{busy ? 'Drafting…' : 'Draft questions'}</GhostButton>}
        <GhostButton type="button" onClick={() => setQuestions([...questions, { skill: 'General', question: '', goodAnswer: '' }])}>Add question</GhostButton>
      </div>
      <p className="text-[11px] text-[color:var(--text-muted)]">Ask every candidate in this stage the same questions. Questions are about the job, never about personal life.</p>
      <div className="space-y-2">
        {questions.map((q, i) => (
          <div key={i} className="space-y-1 rounded-lg border border-[color:var(--border-subtle)] p-2">
            <div className="flex gap-2">
              <TextInput className="!w-32" value={q.skill} onChange={(e) => edit(i, { skill: e.target.value })} aria-label="Skill" />
              <TextInput value={q.question} onChange={(e) => edit(i, { question: e.target.value })} aria-label="Question" />
              <GhostButton type="button" onClick={() => setQuestions(questions.filter((_q, j) => j !== i))}>Remove</GhostButton>
            </div>
            <TextArea rows={2} value={q.goodAnswer} onChange={(e) => edit(i, { goodAnswer: e.target.value })} placeholder="What a good answer covers" aria-label="Good answer" />
          </div>
        ))}
      </div>
      {ai && <AiWhy ai={ai} label="Drafted with AI." />}
      {error && <p className="text-xs text-red-500">{error}</p>}
    </Modal>
  );
}
