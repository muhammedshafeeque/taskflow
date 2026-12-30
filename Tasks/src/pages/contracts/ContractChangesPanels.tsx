import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { absoluteApiUrl, contractsApi, uploadFile, type ContractAmendment, type ContractTerms, type CrmContract } from '../../lib/api';

/** MSA → statements of work, and amendments with the value history (AUT-138). */

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
function fileHref(url: string): string {
  return url.startsWith('http') ? url : absoluteApiUrl(url.replace(/^\/api/, ''));
}

const field = 'w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm';

function money(n: number | undefined | null, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n) || 0);
  } catch {
    return `${currency} ${(Number(n) || 0).toLocaleString()}`;
  }
}

function day(v?: string | null): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
}

function accountIdOf(c: CrmContract): string {
  return typeof c.accountId === 'object' && c.accountId ? c.accountId._id : String(c.accountId ?? '');
}

const FIELD_LABEL: Record<string, string> = { value: 'Value', endDate: 'End date', hoursIncluded: 'Included hours', hourlyRate: 'Hourly rate' };

function termText(fieldName: string, v: unknown, currency: string): string {
  if (v === null || v === undefined || v === '') return '—';
  if (fieldName === 'endDate') return day(String(v));
  if (fieldName === 'value' || fieldName === 'hourlyRate') return money(Number(v), currency);
  if (fieldName === 'hoursIncluded') return `${v}h`;
  return String(v);
}

export function ContractStructurePanel({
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
  const [msas, setMsas] = useState<CrmContract[] | null>(null);
  const [pick, setPick] = useState('');
  const [error, setError] = useState('');
  const isMsa = contract.kind === 'msa';
  const accountId = accountIdOf(contract);

  useEffect(() => {
    if (isMsa || !canManage || !accountId) return;
    void contractsApi.list(token, { kind: 'msa', accountId }).then((r) => {
      if (r.success && r.data) setMsas(r.data.filter((m) => m.status === 'draft' || m.status === 'active'));
    });
  }, [isMsa, canManage, accountId, token]);

  async function setParent(parentContractId: string | null) {
    setError('');
    const r = await contractsApi.update(contract._id, { parentContractId }, token);
    if (!r.success) {
      setError(r.message ?? 'Could not change the MSA');
      return;
    }
    const fresh = await contractsApi.get(contract._id, token);
    if (fresh.success && fresh.data) onChange(fresh.data);
    setPick('');
  }

  if (isMsa) {
    const sows = contract.sows ?? [];
    return (
      <div className={box}>
        <div>
          <h2 className="text-sm font-semibold">Statements of work</h2>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">The statements of work under this MSA. They inherit its terms unless they set their own.</p>
        </div>
        {(contract.committedByCurrency?.length ?? 0) > 0 && (
          <p className="text-sm" aria-label="Committed value">
            Committed: {contract.committedByCurrency!.map((c) => money(c.value, c.currency)).join(' + ')}
            <span className="text-[color:var(--text-muted)]"> (cancelled ones left out)</span>
          </p>
        )}
        {sows.length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)]">No statements of work yet. Open a contract for this customer and put it under this MSA.</p>
        ) : (
          <ul className="space-y-1.5 text-sm" aria-label="Statements of work">
            {sows.map((s) => (
              <li key={s._id} className="flex flex-wrap justify-between gap-2">
                <Link to={`/contracts/${s._id}`} className="text-[color:var(--accent)] hover:underline">
                  {s.title}
                </Link>
                <span className="text-[color:var(--text-muted)] tabular-nums">
                  <span className="capitalize">{s.status}</span> · {money(s.value, s.currency)} · {day(s.startDate)} to {day(s.endDate)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const inherited = contract.inheritedTerms;
  const slaName = (v: unknown) => (v && typeof v === 'object' && 'name' in (v as object) ? (v as { name: string }).name : String(v ?? ''));
  if (!contract.parent && !canManage) return null;
  return (
    <div className={box}>
      <div>
        <h2 className="text-sm font-semibold">Master agreement</h2>
        <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">A statement of work sits under an MSA with the same customer and inherits its terms.</p>
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {contract.parent ? (
        <div className="space-y-2 text-sm">
          <p>
            Statement of work under{' '}
            <Link to={`/contracts/${contract.parent._id}`} className="text-[color:var(--accent)] hover:underline">
              {contract.parent.title}
            </Link>
            {canManage && (
              <button type="button" className="ml-3 text-xs text-red-400 hover:underline" onClick={() => void setParent(null)}>
                Take it out
              </button>
            )}
          </p>
          {inherited && (
            <ul className="space-y-1 text-[13px]" aria-label="Inherited terms">
              <li>
                SLA: {inherited.slaPolicy ? slaName(inherited.slaPolicy.value) : 'none'}
                {inherited.slaPolicy?.from === 'msa' && <span className="text-[color:var(--text-muted)]"> (from the MSA)</span>}
              </li>
              <li>
                Hourly rate: {inherited.hourlyRate ? money(inherited.hourlyRate.value, inherited.hourlyRate.currency ?? contract.currency) : 'none'}
                {inherited.hourlyRate?.from === 'msa' && <span className="text-[color:var(--text-muted)]"> (from the MSA)</span>}
              </li>
            </ul>
          )}
        </div>
      ) : (
        <p className="text-sm text-[color:var(--text-muted)]">Not under an MSA.</p>
      )}
      {canManage && !contract.parent && msas !== null && (
        msas.length === 0 ? (
          <p className="text-xs text-[color:var(--text-muted)]">This customer has no open MSA.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select className={`${field} max-w-sm`} value={pick} onChange={(e) => setPick(e.target.value)} aria-label="MSA">
              <option value="">Choose an MSA…</option>
              {msas.map((m) => (
                <option key={m._id} value={m._id}>
                  {m.title}
                </option>
              ))}
            </select>
            <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={!pick} onClick={() => void setParent(pick)}>
              Put under this MSA
            </button>
          </div>
        )
      )}
    </div>
  );
}

function changeSummary(a: ContractAmendment, currency: string): string {
  const parts: string[] = [];
  const c = a.changes;
  if (c.valueDelta) parts.push(`value ${c.valueDelta > 0 ? '+' : '−'}${money(Math.abs(c.valueDelta), currency)}`);
  if (c.endDate) parts.push(`end date ${day(c.endDate)}`);
  if (c.hoursDelta) parts.push(`hours ${c.hoursDelta > 0 ? '+' : ''}${c.hoursDelta}`);
  if (c.hourlyRate !== undefined) parts.push(`rate ${money(c.hourlyRate, currency)}/h`);
  if (c.scope) parts.push('scope');
  return parts.join(', ');
}

const TERMS: Array<keyof ContractTerms> = ['value', 'endDate', 'hoursIncluded', 'hourlyRate'];

const ROUND_LABEL: Record<string, string> = {
  sent: 'Out for signature',
  partially_signed: 'Partly signed',
  signed: 'Signed',
  declined: 'Declined',
  cancelled: 'Signature request cancelled',
};

/** Who signs an amendment next: the contract's signers, customer side first, in order (AUT-296). */
function nextAmendmentSigner(contract: CrmContract, a: ContractAmendment) {
  if (!a.signing || !['sent', 'partially_signed'].includes(a.signing.status)) return null;
  const done = new Set(a.signing.signatures.map((s) => s.signatoryId));
  const order = [...(contract.signatories ?? [])].sort((x, y) => (x.side === y.side ? x.order - y.order : x.side === 'customer' ? -1 : 1));
  return order.find((s) => !done.has(s._id)) ?? null;
}

export function ContractAmendmentsPanel({
  contract,
  token,
  canManage,
  onChange,
  userId,
}: {
  contract: CrmContract;
  token: string;
  canManage: boolean;
  onChange: (c: CrmContract) => void;
  userId?: string;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [consent, setConsent] = useState<Record<string, boolean>>({});
  const [stopReason, setStopReason] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [valueDelta, setValueDelta] = useState('');
  const [endDate, setEndDate] = useState('');
  const [hoursDelta, setHoursDelta] = useState('');
  const [hourlyRate, setHourlyRate] = useState('');
  const [scope, setScope] = useState('');
  const [dropReason, setDropReason] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const amendments = contract.amendments ?? [];
  const history = contract.valueHistory ?? [];
  const canAmend = canManage && (contract.status === 'draft' || contract.status === 'active');

  async function run(p: Promise<{ success: boolean; data?: CrmContract; message?: string }>): Promise<boolean> {
    setBusy(true);
    setError('');
    const r = await p;
    setBusy(false);
    if (r.success && r.data) {
      onChange(r.data);
      return true;
    }
    setError(r.message ?? 'Something went wrong');
    return false;
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const changes: ContractAmendment['changes'] = {};
    if (valueDelta.trim()) changes.valueDelta = Number(valueDelta);
    if (endDate) changes.endDate = endDate;
    if (hoursDelta.trim()) changes.hoursDelta = Number(hoursDelta);
    if (hourlyRate.trim()) changes.hourlyRate = Number(hourlyRate);
    if (scope.trim()) changes.scope = scope.trim();
    // The amendment's document, to keep with it or send for signature (AUT-296).
    let document: { url: string; originalName: string; mimeType: string; size: number } | undefined;
    if (file) {
      setBusy(true);
      setError('');
      const up = await uploadFile(file, token);
      setBusy(false);
      if (!up.success || !up.data) {
        if (!up.cancelled) setError(up.message ?? 'Upload failed');
        return;
      }
      document = up.data;
    }
    const ok = await run(contractsApi.createAmendment(contract._id, { reason: reason.trim(), effectiveDate, changes, ...(document ? { document } : {}) }, token));
    if (ok) {
      setFile(null);
      setOpen(false);
      setReason('');
      setValueDelta('');
      setEndDate('');
      setHoursDelta('');
      setHourlyRate('');
      setScope('');
    }
  }

  if (!canAmend && amendments.length === 0 && history.length === 0) return null;

  return (
    <div className={box}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Amendments and value history</h2>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">An amendment changes the contract once it is approved. The original terms stay visible.</p>
        </div>
        {canAmend && !open && (
          <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setOpen(true)}>
            New amendment
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}

      {contract.original && (
        <table className="w-full text-sm" aria-label="Original and current terms">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <th className="py-1 font-normal">Term</th>
              <th className="py-1 font-normal">Original</th>
              <th className="py-1 font-normal">Now</th>
            </tr>
          </thead>
          <tbody>
            {TERMS.map((t) => (
              <tr key={t}>
                <td className="py-1">{FIELD_LABEL[t]}</td>
                <td className="py-1 tabular-nums">{termText(t, contract.original![t], contract.currency)}</td>
                <td className="py-1 tabular-nums">{termText(t, (contract as unknown as Record<string, unknown>)[t], contract.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {open && (
        <form className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-3" onSubmit={submit}>
          <input className={field} placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" required />
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs text-[color:var(--text-muted)]">
              Takes effect
              <input type="date" className={field} value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              Value change ({contract.currency}, use minus to lower it)
              <input type="number" step="0.01" className={field} value={valueDelta} onChange={(e) => setValueDelta(e.target.value)} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              New end date
              <input type="date" className={field} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              Hours change
              <input type="number" className={field} value={hoursDelta} onChange={(e) => setHoursDelta(e.target.value)} />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              New hourly rate
              <input type="number" step="0.01" min="0" className={field} value={hourlyRate} onChange={(e) => setHourlyRate(e.target.value)} />
            </label>
          </div>
          <textarea className={field} rows={2} placeholder="Scope change (optional)" value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Scope change" />
          <label className="block text-xs text-[color:var(--text-muted)]">
            The amendment's document (optional; a PDF can be sent for signature)
            <input type="file" accept=".pdf,.doc,.docx" className="mt-1 block text-sm" aria-label="Amendment document" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <div className="flex gap-2">
            <button type="submit" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy || !reason.trim()}>
              Save as draft
            </button>
            <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {amendments.length > 0 && (
        <ul className="space-y-3 text-sm" aria-label="Amendments">
          {[...amendments].reverse().map((a) => (
            <li key={a._id} className="space-y-1">
              <div className="flex flex-wrap justify-between gap-2">
                <span>
                  <span className="font-medium">Amendment {a.number}</span> · {a.reason}
                  {a.source === 'change_request' && <span className="ml-2 text-xs text-[color:var(--text-muted)]">from {a.changeRequestKey ?? 'a change request'}</span>}
                </span>
                <span className="text-xs capitalize text-[color:var(--text-muted)]">
                  {a.status} · effective {day(a.effectiveDate)}
                </span>
              </div>
              <p className="text-[13px] text-[color:var(--text-muted)]">{changeSummary(a, contract.currency) || 'No change to the terms'}</p>
              {a.changes.scope && <p className="whitespace-pre-wrap text-[13px]">{a.changes.scope}</p>}
              {a.status === 'cancelled' && a.cancelReason && <p className="text-[13px] text-[color:var(--text-muted)]">Dropped: {a.cancelReason}</p>}
              <AmendmentSigning
                contract={contract}
                a={a}
                canManage={canAmend}
                userId={userId}
                busy={busy}
                typed={typed[a._id] ?? ''}
                consent={Boolean(consent[a._id])}
                stopReason={stopReason[a._id] ?? ''}
                onTyped={(v) => setTyped((m) => ({ ...m, [a._id]: v }))}
                onConsent={(v) => setConsent((m) => ({ ...m, [a._id]: v }))}
                onStopReason={(v) => setStopReason((m) => ({ ...m, [a._id]: v }))}
                onSend={() => void run(contractsApi.sendAmendmentForSignature(contract._id, a._id, '', token))}
                onRemind={() => void run(contractsApi.remindAmendmentSigner(contract._id, a._id, token))}
                onCancel={() => void run(contractsApi.cancelAmendmentSignature(contract._id, a._id, (stopReason[a._id] ?? '').trim(), token))}
                onCountersign={() => void run(contractsApi.countersignAmendment(contract._id, a._id, (typed[a._id] ?? '').trim(), token))}
              />
              {canAmend && a.status === 'draft' && !(a.signing && ['sent', 'partially_signed'].includes(a.signing.status)) && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button type="button" className="btn-primary rounded-lg px-3 py-1 text-xs" disabled={busy} onClick={() => void run(contractsApi.approveAmendment(contract._id, a._id, token))}>
                    Approve and apply
                  </button>
                  <input
                    className={`${field} max-w-xs py-1 text-xs`}
                    placeholder="Reason to drop it"
                    aria-label={`Reason to drop amendment ${a.number}`}
                    value={dropReason[a._id] ?? ''}
                    onChange={(e) => setDropReason((m) => ({ ...m, [a._id]: e.target.value }))}
                  />
                  <button
                    type="button"
                    className="rounded-lg border border-red-500/30 px-3 py-1 text-xs text-red-400"
                    disabled={busy || !(dropReason[a._id] ?? '').trim()}
                    onClick={() => void run(contractsApi.cancelAmendment(contract._id, a._id, (dropReason[a._id] ?? '').trim(), token))}
                  >
                    Drop
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {history.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-[color:var(--text-muted)]">Value history ({history.length})</summary>
          <ul className="mt-2 space-y-1 text-xs" aria-label="Value history">
            {[...history].reverse().map((h, i) => (
              <li key={`${h.at}-${i}`} className="flex flex-wrap justify-between gap-2">
                <span>
                  {h.changes.map((c) => `${FIELD_LABEL[c.field] ?? c.field}: ${termText(c.field, c.from, contract.currency)} → ${termText(c.field, c.to, contract.currency)}`).join('; ')}
                </span>
                <span className="text-[color:var(--text-muted)]">
                  {h.source === 'amendment' ? `Amendment ${h.amendmentNumber}` : 'Edited'} · {day(h.at)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** An amendment's document and its signing round (AUT-296). */
function AmendmentSigning(props: {
  contract: CrmContract;
  a: ContractAmendment;
  canManage: boolean;
  userId?: string;
  busy: boolean;
  typed: string;
  consent: boolean;
  stopReason: string;
  onTyped: (v: string) => void;
  onConsent: (v: boolean) => void;
  onStopReason: (v: string) => void;
  onSend: () => void;
  onRemind: () => void;
  onCancel: () => void;
  onCountersign: () => void;
}) {
  const { contract, a, canManage, userId, busy } = props;
  const round = a.signing;
  const open = Boolean(round && ['sent', 'partially_signed'].includes(round.status));
  const next = nextAmendmentSigner(contract, a);
  const myTurn = Boolean(next && next.side === 'company' && next.userId === userId);
  const hasSigners = (contract.signatories ?? []).some((s) => s.side === 'customer') && (contract.signatories ?? []).some((s) => s.side === 'company');
  const isPdf = Boolean(a.document && /\.pdf$/i.test(a.document.originalName));
  const canSend = canManage && a.status === 'draft' && !open && round?.status !== 'signed';
  if (!a.document && !round) return null;
  return (
    <div className="space-y-1.5 text-[13px]">
      {a.document && (
        <p>
          <a href={fileHref(round?.status === 'signed' && round.signedCopyUrl ? round.signedCopyUrl : a.document.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            {round?.status === 'signed' && round.signedCopyUrl ? 'Signed amendment (with signature page)' : a.document.originalName}
          </a>
          {round && <span className="ml-2 text-xs text-[color:var(--text-muted)]">{ROUND_LABEL[round.status] ?? round.status}</span>}
        </p>
      )}
      {round?.status === 'declined' && <p className="text-rose-400">Declined by {round.declinedBy}: {round.declineReason}</p>}
      {open && <p className="text-[color:var(--text-muted)]">{next ? `Waiting for ${next.name}.` : ''}</p>}
      {round && round.signatures.length > 0 && (
        <ul className="text-xs text-[color:var(--text-muted)]" aria-label={`Amendment ${a.number} signatures`}>
          {round.signatures.map((s) => (
            <li key={s.signatoryId}>
              {s.name} signed as "{s.typedName}" on {new Date(s.signedAt).toLocaleString()}
            </li>
          ))}
        </ul>
      )}
      {canSend && a.document && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary rounded-lg px-3 py-1 text-xs" disabled={busy || !isPdf || !hasSigners} onClick={props.onSend}>
            Send amendment {a.number} for signature
          </button>
          {!isPdf && <span className="text-xs text-amber-500">Attach it as a PDF to send it for signature.</span>}
          {isPdf && !hasSigners && <span className="text-xs text-amber-500">Choose the contract's signers first, under Agreement and signatures.</span>}
        </div>
      )}
      {open && myTurn && (
        <div className="space-y-1.5">
          <input className={field} placeholder="Type your full name to counter-sign" aria-label={`Counter-sign amendment ${a.number}`} value={props.typed} onChange={(e) => props.onTyped(e.target.value)} />
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={props.consent} onChange={(e) => props.onConsent(e.target.checked)} />I agree that typing my name is my electronic signature.
          </label>
          <button type="button" className="btn-primary rounded-lg px-3 py-1 text-xs" disabled={busy || !props.consent || props.typed.trim().length < 2} onClick={props.onCountersign}>
            Counter-sign amendment {a.number}
          </button>
        </div>
      )}
      {open && canManage && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary rounded-lg px-3 py-1 text-xs" disabled={busy} onClick={props.onRemind}>
            Send a reminder
          </button>
          <input className={`${field} max-w-xs py-1 text-xs`} placeholder="Reason to cancel the signature request" aria-label={`Reason to cancel signing amendment ${a.number}`} value={props.stopReason} onChange={(e) => props.onStopReason(e.target.value)} />
          <button type="button" className="rounded-lg border border-red-500/30 px-3 py-1 text-xs text-red-400" disabled={busy || !props.stopReason.trim()} onClick={props.onCancel}>
            Cancel signature request
          </button>
        </div>
      )}
    </div>
  );
}
