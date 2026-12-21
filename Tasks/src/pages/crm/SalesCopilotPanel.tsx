import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiAlertTriangle, FiPlus, FiZap } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { aiApi, crmApi, salesCopilotApi, type DealCopilot, type DealNotesUpdate, type ProposalDraft } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { AiSuggestion, AiWhy } from '../../components/ai/AiSuggestion';
import { useAiFeature } from '../../components/ai/aiStatus';
import { canAny } from '../../utils/moduleAccess';
import { btnPrimary, btnSecondary, inputCls } from './crmFormat';

const DAY = 86_400_000;
const card = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] card-shadow p-4 sm:p-5 space-y-4';
type Tool = 'email' | 'notes' | 'proposal' | null;

/** Sales copilot on a deal (AUT-114): risks with a fix, next best actions, and writing help that is only saved when accepted. */
export function SalesCopilotPanel({ dealId, open, onChange, onError }: { dealId: string; open: boolean; onChange: () => void; onError: (m: string) => void }) {
  const { token, user } = useAuth();
  const navigate = useNavigate();
  const aiOn = useAiFeature(token, 'sales_copilot');
  const canLog = canAny(user, 'taskflow.crm.activity.create');
  const canUpdate = canAny(user, 'taskflow.crm.deal.update');
  const canQuote = canAny(user, 'taskflow.crm.quote.create');
  const [data, setData] = useState<DealCopilot | null>(null);
  const [tick, setTick] = useState(0);
  const [tool, setTool] = useState<Tool>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState<{ subject: string; body: string; ai: DealNotesUpdate['ai'] } | null>(null);
  const [notes, setNotes] = useState<DealNotesUpdate | null>(null);
  const [proposal, setProposal] = useState<ProposalDraft | null>(null);

  useLoad(token && open ? `${dealId}:${tick}` : null, async (active) => {
    const r = await salesCopilotApi.deal(dealId, token!);
    if (active() && r.success && r.data) setData(r.data);
  });

  if (!open) return null;

  const take = async (key: string) => {
    const r = await salesCopilotApi.takeAction(dealId, key, token!);
    if (!r.success) return onError(r.message ?? 'Could not add the follow-up');
    setTick((t) => t + 1);
    onChange();
  };

  const run = async () => {
    setBusy(true);
    if (tool === 'email') {
      const r = await salesCopilotApi.email(dealId, input, token!);
      if (r.success && r.data) setEmail(r.data); else onError(r.message ?? 'Could not draft the email');
    } else if (tool === 'notes') {
      const r = await salesCopilotApi.notes(dealId, input, token!);
      if (r.success && r.data) setNotes(r.data); else onError(r.message ?? 'Could not read the notes');
    } else if (tool === 'proposal') {
      const r = await salesCopilotApi.proposal(dealId, input, token!);
      if (r.success && r.data) setProposal(r.data); else onError(r.message ?? 'Could not draft the proposal');
    }
    setBusy(false);
  };

  const applyNotes = async (n: DealNotesUpdate) => {
    setBusy(true);
    if (Object.keys(n.fields).length) {
      const r = await crmApi.updateDeal(dealId, n.fields as never, token!);
      if (!r.success) { setBusy(false); return onError(r.message ?? 'Could not update the deal'); }
    }
    for (const s of n.nextSteps) {
      await crmApi.createActivity({ relatedType: 'deal', relatedId: dealId, type: s.type as never, subject: s.subject, dueAt: new Date(Date.now() + s.dueInDays * DAY).toISOString(), assigneeId: user?.id }, token!);
    }
    void aiApi.outcome(n.ai.id, 'accepted', token!);
    setNotes(null);
    setBusy(false);
    setTick((t) => t + 1);
    onChange();
  };

  const toQuote = async (p: ProposalDraft) => {
    setBusy(true);
    const { ai, basedOn: _b, ...draft } = p;
    const r = await salesCopilotApi.proposalToQuote(dealId, draft, token!);
    setBusy(false);
    if (!r.success || !r.data) return onError(r.message ?? 'Could not create the quotation');
    void aiApi.outcome(ai.id, 'accepted', token!);
    navigate(`/crm/quotes/${r.data._id}`);
  };

  const tools: Array<[Tool, string, string, boolean]> = [
    ['email', 'Follow-up email', 'What should the email do? (optional)', canUpdate],
    ['notes', 'Notes to updates', 'Paste call or meeting notes', canUpdate],
    ['proposal', 'Proposal draft', 'Discovery notes (or leave empty to use the meetings logged on the deal)', canQuote],
  ];

  return (
    <section className={card} aria-label="Sales copilot">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold flex items-center gap-2"><FiZap /> Copilot</h2>
        {data?.lastContactDays != null && <span className="text-[12px] text-[color:var(--text-muted)]">Last contact {data.lastContactDays}d ago</span>}
      </div>

      {data && !data.risks.length && !data.actions.length && <p className="text-sm text-[color:var(--text-muted)]">Nothing to flag on this deal.</p>}
      {data?.risks.length ? (
        <ul className="space-y-2">
          {data.risks.map((r) => (
            <li key={r.key} className={`rounded-xl border px-3 py-2 text-sm ${r.severity === 'high' ? 'border-red-500/40 bg-red-500/5' : 'border-amber-500/40 bg-amber-500/5'}`}>
              <p className="font-medium flex items-center gap-1.5"><FiAlertTriangle /> {r.text}</p>
              <p className="text-[12px] text-[color:var(--text-muted)]">{r.fix}</p>
            </li>
          ))}
        </ul>
      ) : null}
      {data?.actions.length ? (
        <div className="space-y-2">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">Next best action</p>
          {data.actions.map((a) => (
            <div key={a.key} className="flex items-center justify-between gap-3 text-sm">
              <div className="min-w-0">
                <p className="font-medium">{a.label}</p>
                <p className="text-[12px] text-[color:var(--text-muted)]">{a.why}</p>
              </div>
              {canLog && <button type="button" className={btnSecondary} onClick={() => void take(a.key)} title={`Add "${a.followUp.subject}" due in ${a.followUp.dueInDays} days`}><FiPlus /> Follow-up</button>}
            </div>
          ))}
        </div>
      ) : null}

      {aiOn && (
        <div className="space-y-3 border-t border-[color:var(--border-subtle)] pt-3">
          <div className="flex flex-wrap gap-2">
            {tools.filter((t) => t[3]).map(([key, label]) => (
              <button key={key} type="button" className={tool === key ? btnPrimary : btnSecondary} onClick={() => { setTool(tool === key ? null : key); setInput(''); }}>{label}</button>
            ))}
          </div>
          {tool && (
            <div className="space-y-2">
              <textarea aria-label="Copilot input" className={inputCls} rows={tool === 'email' ? 2 : 6} placeholder={tools.find((t) => t[0] === tool)![2]} value={input} onChange={(e) => setInput(e.target.value)} />
              <button type="button" className={btnPrimary} disabled={busy || (tool === 'notes' && !input.trim())} onClick={() => void run()}>{busy ? 'Working…' : 'Draft'}</button>
            </div>
          )}
          {email && (
            <AiSuggestion key={email.ai.id} heading={email.subject} text={email.body} ai={email.ai} token={token!} acceptLabel="Copy email" acceptedLabel="Copied" onAccept={(t) => void navigator.clipboard?.writeText(`${email.subject}\n\n${t}`)} onDismiss={() => setEmail(null)} />
          )}
          {notes && (
            <div className="space-y-2 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-3 text-sm">
              {notes.summary && <p className="whitespace-pre-wrap">{notes.summary}</p>}
              {Object.keys(notes.fields).length > 0 && (
                <ul className="list-disc pl-5">{Object.entries(notes.fields).map(([k, v]) => <li key={k}>{k}: {String(v)}</li>)}</ul>
              )}
              {notes.nextSteps.length > 0 && (
                <ul className="list-disc pl-5">{notes.nextSteps.map((s) => <li key={s.subject}>{s.type}: {s.subject} (in {s.dueInDays} days)</li>)}</ul>
              )}
              <div className="flex gap-2">
                <button type="button" className={btnPrimary} disabled={busy} onClick={() => void applyNotes(notes)}>Apply to deal</button>
                <button type="button" className={btnSecondary} onClick={() => { void aiApi.outcome(notes.ai.id, 'dismissed', token!); setNotes(null); }}>Dismiss</button>
              </div>
              <AiWhy ai={notes.ai} />
            </div>
          )}
          {proposal && (
            <div className="space-y-2 rounded-xl border border-[color:var(--accent)]/40 bg-[color:var(--accent)]/5 p-3 text-sm">
              <p className="font-semibold">{proposal.title}</p>
              <p className="whitespace-pre-wrap text-[13px]">{proposal.scope}</p>
              {proposal.timeline.length > 0 && <p className="text-[12px]">Timeline: {proposal.timeline.map((t) => `${t.phase} (${t.weeks}w)`).join(' → ')}</p>}
              <table className="w-full text-[12px]">
                <thead><tr className="text-left text-[color:var(--text-muted)]"><th>Line</th><th>Skill</th><th className="text-right">Hours</th></tr></thead>
                <tbody>{proposal.lineItems.map((l, i) => <tr key={i}><td>{l.description}</td><td>{l.skill}</td><td className="text-right">{l.hours}</td></tr>)}</tbody>
              </table>
              {proposal.basedOn.length > 0 && <p className="text-[12px] text-[color:var(--text-muted)]">Based on: {proposal.basedOn.map((b) => b.title).join(', ')}</p>}
              <div className="flex gap-2">
                <button type="button" className={btnPrimary} disabled={busy || !proposal.lineItems.length} onClick={() => void toQuote(proposal)}>Create draft quotation</button>
                <button type="button" className={btnSecondary} onClick={() => { void aiApi.outcome(proposal.ai.id, 'dismissed', token!); setProposal(null); }}>Dismiss</button>
              </div>
              <AiWhy ai={proposal.ai} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
