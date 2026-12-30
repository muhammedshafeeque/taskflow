import { useEffect, useState } from 'react';
import { PersonMultiSelect, toPeople } from '../../components/people';
import {
  approvalsApi,
  contractsApi,
  type ContractPlaybookRule,
  type ContractReview,
  type ContractReviewPlaybook,
  type CrmContract,
  type ProcurementApprover,
} from '../../lib/api';
import { contractKinds } from '../../lib/modulePickLists';
import { toggleKind } from './contractFormTerms';

/**
 * AI contract review (AUT-144): reads a version of the agreement, fills in the key terms with the words they come
 * from, checks the clauses against the workspace's playbook, compares with an earlier version and suggests
 * obligations. Only what a person ticks goes into the contract.
 */

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const field = 'rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-2 py-1.5 text-sm';
const LEVEL: Record<string, { text: string; tone: string }> = {
  red: { text: 'Red', tone: 'border-rose-500/40 bg-rose-500/5 text-rose-500' },
  amber: { text: 'Amber', tone: 'border-amber-500/40 bg-amber-500/5 text-amber-600' },
  green: { text: 'Green', tone: 'border-emerald-500/40 bg-emerald-500/5 text-emerald-600' },
};

function shown(v: unknown): string {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return v.toLocaleString();
  return String(v ?? '');
}

const today = () => new Date().toISOString().slice(0, 10);

export function ContractReviewPanel({
  contract,
  token,
  canManage,
  onChange,
}: {
  contract: CrmContract;
  token: string;
  canManage: boolean;
  onChange: (c: CrmContract) => void;
}) {
  const versions = (contract.documents ?? []).filter((d) => d.source !== 'certificate' && d.source !== 'signed_copy');
  const [reviews, setReviews] = useState<ContractReview[]>([]);
  const [documentId, setDocumentId] = useState(String(contract.currentDocumentId ?? ''));
  const [compareTo, setCompareTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [playbook, setPlaybook] = useState<ContractReviewPlaybook | null>(null);
  const [editing, setEditing] = useState(false);
  const [rules, setRules] = useState<ContractPlaybookRule[]>([]);
  const [approvers, setApprovers] = useState<string[]>([]);
  const [people, setPeople] = useState<ProcurementApprover[]>([]);

  useEffect(() => {
    let active = true;
    void contractsApi.reviews(contract._id, token).then((r) => active && r.success && r.data && setReviews(r.data));
    void contractsApi.reviewPlaybook(token).then((r) => active && r.success && r.data && setPlaybook(r.data));
    return () => {
      active = false;
    };
  }, [contract._id, token]);

  const latest = reviews[0] ?? null;

  async function run() {
    setBusy(true);
    setError('');
    setMessage('');
    const r = await contractsApi.review(contract._id, { documentId: documentId || undefined, compareToDocumentId: compareTo || undefined }, token);
    setBusy(false);
    if (r.success && r.data) {
      setReviews([r.data, ...reviews]);
      setChosen([]);
    } else setError(r.message ?? 'The review did not work');
  }

  async function apply() {
    if (!latest) return;
    setError('');
    const r = await contractsApi.applyReviewTerms(contract._id, latest._id, chosen, token);
    if (r.success && r.data) {
      // Reload the whole contract so the other panels see its new terms.
      const fresh = await contractsApi.get(contract._id, token);
      onChange(fresh.success && fresh.data ? (fresh.data as CrmContract) : r.data);
      setMessage(`${chosen.length} term${chosen.length === 1 ? '' : 's'} put into the contract.`);
      setReviews(reviews.map((x, i) => (i === 0 ? { ...x, terms: x.terms.map((t) => (chosen.includes(t.field) ? { ...t, appliedAt: new Date().toISOString() } : t)) } : x)));
      setChosen([]);
    } else setError(r.message ?? 'The terms could not be saved');
  }

  async function addObligation(o: ContractReview['obligations'][number]) {
    setError('');
    const current = await contractsApi.obligations(contract._id, token);
    if (!current.success || !current.data) return setError(current.message ?? 'Could not load the obligations');
    const list = current.data.obligations.map((x) => ({
      _id: x._id,
      title: x.title,
      party: x.party,
      kind: x.kind,
      recurrence: x.recurrence,
      dueDate: x.dueDate.slice(0, 10),
      ownerId: x.ownerId,
      evidenceUrl: x.evidenceUrl,
      ...(x.status === 'cancelled' ? { status: 'cancelled' as const } : {}),
    }));
    const r = await contractsApi.setObligations(contract._id, [...list, { title: o.title, party: o.party, recurrence: o.recurrence, dueDate: o.due ?? today() }], token);
    if (r.success) setMessage(`"${o.title}" added to the obligations${o.due ? '' : ' with today as its due date; change it there'}.`);
    else setError(r.message ?? 'Could not add the obligation');
  }

  function startEditing() {
    setRules(playbook?.rules ?? []);
    setApprovers(playbook?.redFlagApproverIds ?? []);
    setEditing(true);
    if (!people.length) void approvalsApi.people(token).then((r) => r.success && r.data && setPeople(r.data));
  }

  async function savePlaybook() {
    const r = await contractsApi.saveReviewPlaybook({ rules, redFlagApproverIds: approvers }, token);
    if (r.success && r.data) {
      setPlaybook(r.data);
      setEditing(false);
      setError('');
    } else setError(r.message ?? 'The playbook could not be saved');
  }

  return (
    <section className={box} aria-label="AI contract review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">AI review</h2>
        {canManage && !editing && (
          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={startEditing}>
            Playbook ({playbook?.rules.length ?? 0} rules)
          </button>
        )}
      </div>

      {editing && (
        <div className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3" aria-label="Playbook">
          <p className="text-xs text-[color:var(--text-muted)]">Your rules for clauses. The review checks each one; nothing is built in.</p>
          {rules.map((r, i) => (
            <div key={r._id ?? i} className="grid gap-2 sm:grid-cols-[1fr_2fr_auto_auto]">
              <input className={field} aria-label="Rule title" placeholder="Payment terms" value={r.title} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
              <input className={field} aria-label="What the clause must say" placeholder="Invoices are payable within 45 days at most" value={r.rule} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, rule: e.target.value } : x)))} />
              <select className={field} aria-label="When broken" value={r.severity} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, severity: e.target.value as 'amber' | 'red' } : x)))}>
                <option value="red">Red when broken</option>
                <option value="amber">Amber when broken</option>
              </select>
              <button type="button" className="text-xs text-[color:var(--text-muted)] hover:underline" onClick={() => setRules(rules.filter((_, j) => j !== i))}>
                Remove
              </button>
              <input className={`${field} sm:col-span-4`} aria-label="Fallback wording" placeholder="Wording to propose instead (optional)" value={r.fallback ?? ''} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, fallback: e.target.value } : x)))} />
              <div className="flex flex-wrap items-center gap-3 text-xs sm:col-span-4" role="group" aria-label={`Contract kinds for ${r.title || 'this rule'}`}>
                <span className="text-[color:var(--text-muted)]">Only for:</span>
                {contractKinds(r.kinds).map((k) => (
                  <label key={k.id} className="flex items-center gap-1">
                    <input type="checkbox" checked={Boolean(r.kinds?.includes(k.id))} onChange={(e) => setRules(rules.map((x, j) => (j === i ? { ...x, kinds: toggleKind(x.kinds, k.id, e.target.checked) } : x)))} />
                    {k.label}
                  </label>
                ))}
                {!r.kinds?.length && <span className="text-[color:var(--text-muted)]">(none ticked: every kind)</span>}
              </div>
            </div>
          ))}
          <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setRules([...rules, { title: '', rule: '', severity: 'red', fallback: '' }])}>
            Add a rule
          </button>
          <div className="space-y-1 text-sm">
            <p>Who approves red flags before signing or activation (leave empty to only show them)</p>
            <PersonMultiSelect values={approvers} onChange={setApprovers} people={toPeople(people)} aria-label="Red-flag approvers" />
          </div>
          <div className="flex gap-2">
            <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" onClick={() => void savePlaybook()}>
              Save playbook
            </button>
            <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {versions.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">Upload the agreement to review it.</p>
      ) : (
        canManage && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <select className={field} aria-label="Version to review" value={documentId} onChange={(e) => setDocumentId(e.target.value)}>
              {versions.map((d) => (
                <option key={d._id} value={d._id}>
                  Version {d.version}: {d.originalName}
                </option>
              ))}
            </select>
            <select className={field} aria-label="Compare with" value={compareTo} onChange={(e) => setCompareTo(e.target.value)}>
              <option value="">Don't compare</option>
              {versions
                .filter((d) => d._id !== documentId)
                .map((d) => (
                  <option key={d._id} value={d._id}>
                    Compare with version {d.version}
                  </option>
                ))}
            </select>
            <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy} onClick={() => void run()}>
              {busy ? 'Reviewing…' : 'Review with AI'}
            </button>
          </div>
        )
      )}
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {message && <p className="text-sm text-emerald-600">{message}</p>}

      {latest && (
        <div className="space-y-4">
          <p className="text-sm">
            <span className="text-[color:var(--text-muted)]">
              Version {latest.documentVersion}
              {latest.comparedVersion ? ` compared with version ${latest.comparedVersion}` : ''}:{' '}
            </span>
            {latest.summary}
          </p>

          {latest.terms.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Key terms</h3>
              <ul className="space-y-1.5 text-sm" aria-label="Key terms">
                {latest.terms.map((t) => (
                  <li key={t.field} className="flex items-start gap-2">
                    {canManage && t.applicable && !t.appliedAt ? (
                      <input
                        type="checkbox"
                        className="mt-1"
                        aria-label={`Use ${t.label}`}
                        checked={chosen.includes(t.field)}
                        onChange={(e) => setChosen(e.target.checked ? [...chosen, t.field] : chosen.filter((f) => f !== t.field))}
                      />
                    ) : (
                      <span className="w-[13px]" />
                    )}
                    <div>
                      <span className="font-medium">{t.label}:</span> {shown(t.value)}
                      {t.appliedAt && <span className="text-xs text-emerald-600"> · in the contract</span>}
                      {t.quote && (
                        <p className="text-xs text-[color:var(--text-muted)]">
                          “{t.quote}”{t.page ? ` (page ${t.page})` : ''}
                          {t.verified === false && <span className="text-amber-600"> · these words weren't found in the file, so check them</span>}
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {canManage && (
                <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" disabled={!chosen.length} onClick={() => void apply()}>
                  Put chosen terms into the contract
                </button>
              )}
            </div>
          )}

          {latest.flags.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Playbook check</h3>
              <ul className="space-y-2" aria-label="Playbook check">
                {latest.flags.map((f) => (
                  <li key={f.ruleId} className={`rounded-xl border p-3 text-sm ${LEVEL[f.level].tone}`}>
                    <p className="font-medium">
                      {LEVEL[f.level].text}: {f.ruleTitle}
                      {f.page ? <span className="font-normal"> (page {f.page})</span> : null}
                    </p>
                    <p className="text-[color:var(--text-primary)]">{f.explanation}</p>
                    {f.clause && <p className="mt-1 text-xs text-[color:var(--text-muted)]">“{f.clause}”</p>}
                    {f.fallback && <p className="mt-1 text-xs text-[color:var(--text-primary)]">Suggested wording: {f.fallback}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {latest.changes.length > 0 && (
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">What changed</h3>
              <ul className="list-disc space-y-1 pl-5 text-sm" aria-label="What changed">
                {latest.changes.map((c, i) => (
                  <li key={i}>{c.summary}</li>
                ))}
              </ul>
            </div>
          )}

          {latest.obligations.length > 0 && (
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Obligations in the text</h3>
              <ul className="space-y-1 text-sm" aria-label="Suggested obligations">
                {latest.obligations.map((o, i) => (
                  <li key={i} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {o.title} <span className="text-[color:var(--text-muted)]">· {o.party === 'us' ? 'we owe' : 'the customer owes'}</span>
                    </span>
                    {canManage && (
                      <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void addObligation(o)}>
                        Add to obligations
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-[color:var(--text-muted)]">Written by AI from the agreement. Check each term against the file before you use it.</p>
        </div>
      )}
    </section>
  );
}
