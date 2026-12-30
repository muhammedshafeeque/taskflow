import { useEffect, useState, type FormEvent } from 'react';
import {
  absoluteApiUrl,
  contractsApi,
  uploadFile,
  type ContractSignatory,
  type ContractSignatoryCandidates,
  type CrmContract,
} from '../../lib/api';
import { APP_NAME } from '../../brand';

/** Agreement versions, who signs, and the signature round for one contract (AUT-137). */

/** Only a PDF can go out for signature, so the signature page can be appended to it (AUT-294). */
const isPdf = (name: string) => /\.pdf$/i.test(name);
const IN_PROGRESS = ['sent', 'partially_signed'];
const AGREEMENT_TYPES = '.pdf,.doc,.docx';

function fileHref(url: string): string {
  return url.startsWith('http') ? url : absoluteApiUrl(url.replace(/^\/api/, ''));
}

function when(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

const STATUS_LABEL: Record<string, string> = {
  sent: 'Out for signature',
  partially_signed: 'Partly signed',
  signed: 'Signed',
  declined: 'Declined',
  cancelled: 'Signature request cancelled',
};

/** Customer signers in order, then company signers in order. */
function signingOrder(signers: ContractSignatory[]): ContractSignatory[] {
  const side = (s: ContractSignatory) => (s.side === 'customer' ? 0 : 1);
  return [...signers].sort((a, b) => side(a) - side(b) || a.order - b.order);
}

function nextSignerOf(c: CrmContract): ContractSignatory | null {
  if (!c.signing || !IN_PROGRESS.includes(c.signing.status)) return null;
  const done = new Set(c.signing.signatures.map((s) => s.signatoryId));
  return signingOrder(c.signatories ?? []).find((s) => !done.has(s._id)) ?? null;
}

type SignerPick =
  | { side: 'company'; userId: string; name: string }
  | { side: 'customer'; customerUserId: string; name: string }
  | { side: 'customer'; crmContactId: string; name: string };
/** The id a pick stands for; contacts are prefixed so they can share the customer list (AUT-295). */
const pickId = (p: SignerPick) => (p.side === 'company' ? p.userId : 'crmContactId' in p ? `contact:${p.crmContactId}` : p.customerUserId);

const box = 'rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4';
const input = 'w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm';

export default function ContractSigningPanel({
  contract,
  token,
  userId,
  canManage,
  onChange,
}: {
  contract: CrmContract;
  token: string;
  userId?: string;
  canManage: boolean;
  onChange: (c: CrmContract) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [editingSigners, setEditingSigners] = useState(false);
  const [candidates, setCandidates] = useState<ContractSignatoryCandidates | null>(null);
  const [picks, setPicks] = useState<SignerPick[]>([]);
  const [message, setMessage] = useState('');
  const [typedName, setTypedName] = useState('');
  const [consent, setConsent] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [outsideReason, setOutsideReason] = useState('');
  const [rule, setRule] = useState<boolean | null>(null);
  const [amendmentRule, setAmendmentRule] = useState(false);

  useEffect(() => {
    if (!canManage) return;
    void contractsApi.settings(token).then((r) => {
      if (r.success && r.data) {
        setRule(r.data.requireSignatureToActivate);
        setAmendmentRule(Boolean(r.data.requireSignedAmendments));
      }
    });
  }, [canManage, token]);

  const documents = contract.documents ?? [];
  const agreements = documents.filter((d) => d.source !== 'certificate' && d.source !== 'signed_copy');
  const certificate = documents.find((d) => d.source === 'certificate');
  const signedCopy = documents.find((d) => d.source === 'signed_copy');
  const signing = contract.signing;
  const inProgress = Boolean(signing && IN_PROGRESS.includes(signing.status));
  const signed = signing?.status === 'signed';
  const open = contract.status === 'draft' || contract.status === 'active';
  const editable = canManage && open && !inProgress && !signed;
  const current = documents.find((d) => d._id === contract.currentDocumentId);
  const signers = signingOrder(contract.signatories ?? []);
  const next = nextSignerOf(contract);
  const myTurn = Boolean(next && next.side === 'company' && next.userId === userId);
  const signedAt = new Map((signing?.signatures ?? []).map((s) => [s.signatoryId, s]));

  async function run<T extends { success: boolean; data?: CrmContract; message?: string }>(p: Promise<T>): Promise<boolean> {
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

  async function uploadVersion(file: File | undefined, outside: boolean) {
    if (!file) return;
    if (outside && !outsideReason.trim()) {
      setError(`Say why it was signed outside ${APP_NAME} before uploading the signed copy`);
      return;
    }
    setBusy(true);
    setError('');
    const up = await uploadFile(file, token);
    setBusy(false);
    if (!up.success || !up.data) {
      if (!up.cancelled) setError(up.message ?? 'Upload failed');
      return;
    }
    const ok = outside
      ? await run(contractsApi.signedOutside(contract._id, { ...up.data, reason: outsideReason.trim() }, token))
      : await run(contractsApi.addDocument(contract._id, { ...up.data, note: note.trim() || undefined }, token));
    if (ok) {
      setNote('');
      setOutsideReason('');
    }
  }

  async function startEditingSigners() {
    setError('');
    const r = await contractsApi.signatoryCandidates(contract._id, token);
    if (!r.success || !r.data) {
      setError(r.message ?? 'Could not load who can sign');
      return;
    }
    setCandidates(r.data);
    setPicks(
      signers.map((s): SignerPick =>
        s.side === 'company'
          ? { side: 'company', userId: s.userId ?? '', name: s.name }
          : s.crmContactId
            ? { side: 'customer', crmContactId: s.crmContactId, name: s.name }
            : { side: 'customer', customerUserId: s.customerUserId ?? '', name: s.name }
      )
    );
    setEditingSigners(true);
  }

  async function saveSigners(e: FormEvent) {
    e.preventDefault();
    const ok = await run(
      contractsApi.setSignatories(
        contract._id,
        picks.map((p) =>
          p.side === 'company'
            ? { side: 'company' as const, userId: p.userId }
            : 'crmContactId' in p
              ? { side: 'customer' as const, crmContactId: p.crmContactId }
              : { side: 'customer' as const, customerUserId: p.customerUserId }
        ),
        token
      )
    );
    if (ok) setEditingSigners(false);
  }

  const picked = (id: string) => picks.some((p) => pickId(p) === id);

  return (
    <div className={box}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Agreement and signatures</h2>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
            Upload the agreement, choose who signs, and send it to the customer to sign in the portal.
          </p>
        </div>
        {signing && (
          <span className="rounded-full border border-[color:var(--border-subtle)] px-2.5 py-0.5 text-xs" aria-label="Signature status">
            {STATUS_LABEL[signing.status] ?? signing.status}
            {signed && signing.via === 'outside' ? ` outside ${APP_NAME}` : ''}
          </span>
        )}
      </div>

      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}

      {/* Versions */}
      <section className="space-y-2">
        <h3 className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Versions</h3>
        {agreements.length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)]">No agreement uploaded yet.</p>
        ) : (
          <ul className="space-y-1.5 text-sm" aria-label="Agreement versions">
            {[...agreements].reverse().map((d) => (
              <li key={d._id} className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0">
                  <a href={fileHref(d.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                    Version {d.version}: {d.originalName}
                  </a>
                  {d._id === contract.currentDocumentId && <span className="ml-2 text-xs text-emerald-500">current</span>}
                  {d.source === 'signed_outside' && <span className="ml-2 text-xs">signed outside {APP_NAME}</span>}
                  {d.locked && <span className="ml-2 text-xs text-[color:var(--text-muted)]">locked</span>}
                  {d.note && <span className="block text-[12px] text-[color:var(--text-muted)]">{d.note}</span>}
                </span>
                <span className="text-[color:var(--text-muted)] tabular-nums text-xs">{when(d.uploadedAt)}</span>
              </li>
            ))}
          </ul>
        )}
        {signedCopy && (
          <p className="text-sm">
            <a href={fileHref(signedCopy.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
              Download the signed agreement
            </a>
            <span className="text-[color:var(--text-muted)]"> (one PDF: the agreement, then the signature page and audit trail)</span>
          </p>
        )}
        {certificate && !signedCopy && (
          <p className="text-sm">
            <a href={fileHref(certificate.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
              Download the signature certificate
            </a>
            <span className="text-[color:var(--text-muted)]"> (signature page and audit trail)</span>
          </p>
        )}
        {editable && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <input className={`${input} max-w-xs`} placeholder="What changed in this version (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
            <label className="btn-secondary cursor-pointer rounded-lg px-3 py-2 text-sm">
              {busy ? 'Working…' : agreements.length ? 'Upload new version' : 'Upload agreement'}
              <input
                type="file"
                accept={AGREEMENT_TYPES}
                className="hidden"
                disabled={busy}
                aria-label="Upload agreement version"
                onChange={(e) => {
                  void uploadVersion(e.target.files?.[0], false);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        )}
      </section>

      {/* Signers */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">Signers</h3>
          {editable && !editingSigners && (
            <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => void startEditingSigners()}>
              {signers.length ? 'Change signers' : 'Choose signers'}
            </button>
          )}
        </div>
        {editingSigners && candidates ? (
          <form className="space-y-3" onSubmit={saveSigners}>
            {!candidates.hasCustomerOrg && !(candidates.contacts ?? []).length && (
              <p className="text-sm text-amber-500">Link this contract to a customer with portal users, or to an account with contacts who have an email, to add customer signers.</p>
            )}
            {(candidates.contacts ?? []).length > 0 && (
              <p className="text-[12px] text-[color:var(--text-muted)]">Contacts without a portal account get a personal signing link by email.</p>
            )}
            {(['customer', 'company'] as const).map((side) => (
              <div key={side} className="space-y-1.5">
                <p className="text-xs font-medium">{side === 'customer' ? 'For the customer (sign first, in this order)' : 'For the company (counter-sign, in this order)'}</p>
                <ol className="space-y-1 text-sm">
                  {picks
                    .filter((p) => p.side === side)
                    .map((p, i) => (
                      <li key={`${side}-${i}`} className="flex items-center justify-between gap-2">
                        <span>
                          {i + 1}. {p.name}
                        </span>
                        <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => setPicks((all) => all.filter((x) => x !== p))}>
                          Remove
                        </button>
                      </li>
                    ))}
                </ol>
                <select
                  className={input}
                  aria-label={side === 'customer' ? 'Add customer signer' : 'Add company signer'}
                  value=""
                  onChange={(e) => {
                    const id = e.target.value;
                    if (!id) return;
                    if (side === 'customer' && id.startsWith('contact:')) {
                      const k = (candidates.contacts ?? []).find((x) => `contact:${x.crmContactId}` === id);
                      if (k) setPicks((all) => [...all, { side: 'customer', crmContactId: k.crmContactId, name: k.name }]);
                    } else if (side === 'customer') {
                      const c = candidates.customer.find((x) => x.customerUserId === id);
                      if (c) setPicks((all) => [...all, { side: 'customer', customerUserId: id, name: c.name }]);
                    } else {
                      const c = candidates.company.find((x) => x.userId === id);
                      if (c) setPicks((all) => [...all, { side: 'company', userId: id, name: c.name }]);
                    }
                  }}
                >
                  <option value="">Add a signer…</option>
                  {side === 'customer'
                    ? [
                        ...candidates.customer.filter((c) => !picked(c.customerUserId)).map((c) => (
                          <option key={c.customerUserId} value={c.customerUserId}>
                            {c.name} ({c.email})
                          </option>
                        )),
                        ...(candidates.contacts ?? []).filter((k) => !picked(`contact:${k.crmContactId}`)).map((k) => (
                          <option key={`contact:${k.crmContactId}`} value={`contact:${k.crmContactId}`}>
                            {k.name} ({k.email}) · by email link
                          </option>
                        )),
                      ]
                    : candidates.company.filter((c) => !picked(c.userId)).map((c) => (
                        <option key={c.userId} value={c.userId}>
                          {c.name} ({c.email})
                        </option>
                      ))}
                </select>
              </div>
            ))}
            <div className="flex gap-2">
              <button type="submit" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy}>
                Save signers
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setEditingSigners(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : signers.length === 0 ? (
          <p className="text-sm text-[color:var(--text-muted)]">Nobody chosen yet.</p>
        ) : (
          <ol className="space-y-1 text-sm" aria-label="Signers">
            {signers.map((s) => {
              const sig = signedAt.get(s._id);
              return (
                <li key={s._id} className="flex flex-wrap justify-between gap-2">
                  <span>
                    {s.name} <span className="text-[color:var(--text-muted)]">· {s.side === 'customer' ? 'customer' : 'company'}</span>
                    {next?._id === s._id && <span className="ml-2 text-xs text-amber-500">to sign next</span>}
                  </span>
                  <span className="text-xs text-[color:var(--text-muted)]">{sig ? `Signed as "${sig.typedName}" on ${when(sig.signedAt)}` : ''}</span>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {/* Send */}
      {editable && current && current.source === 'upload' && signers.length > 0 && !editingSigners && (
        <section className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3">
          {!isPdf(current.originalName) && (
            <p className="text-sm text-amber-500" role="note">
              Version {current.version} is a Word file. Save it as a PDF and upload it as a new version to send it for signature, so the signature page can be added to it.
            </p>
          )}
          <textarea className={input} rows={2} placeholder="Message for the signers (optional)" value={message} onChange={(e) => setMessage(e.target.value)} />
          <button
            type="button"
            className="btn-primary rounded-lg px-3 py-1.5 text-sm"
            disabled={busy || !isPdf(current.originalName)}
            onClick={() => void run(contractsApi.sendForSignature(contract._id, message.trim(), token)).then((ok) => ok && setMessage(''))}
          >
            Send version {current.version} for signature
          </button>
        </section>
      )}

      {/* Round in progress */}
      {inProgress && signing && (
        <section className="space-y-3 border-t border-[color:var(--border-subtle)] pt-3">
          <p className="text-sm">
            Version {signing.documentVersion} was sent on {when(signing.sentAt)}.
            {next ? ` Waiting for ${next.name}.` : ''}
          </p>
          {myTurn && (
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void run(contractsApi.countersign(contract._id, typedName.trim(), token));
              }}
            >
              <p className="text-sm font-medium">It's your turn to counter-sign for the company.</p>
              <input className={`${input} max-w-sm`} placeholder="Type your full name" value={typedName} onChange={(e) => setTypedName(e.target.value)} aria-label="Your full name" />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
                I agree to sign this agreement electronically, and the name above is my signature.
              </label>
              <button type="submit" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy || !consent || typedName.trim().length < 2}>
                Counter-sign
              </button>
            </form>
          )}
          {canManage && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" disabled={busy || !next} onClick={() => void run(contractsApi.remindSigner(contract._id, token))}>
                Send a reminder
              </button>
              <input className={`${input} max-w-xs`} placeholder="Reason to cancel" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} aria-label="Reason to cancel" />
              <button
                type="button"
                className="rounded-lg px-3 py-1.5 text-sm text-red-400 border border-red-500/30"
                disabled={busy || !cancelReason.trim()}
                onClick={() => void run(contractsApi.cancelSignature(contract._id, cancelReason.trim(), token)).then((ok) => ok && setCancelReason(''))}
              >
                Cancel request
              </button>
            </div>
          )}
        </section>
      )}

      {signing?.status === 'declined' && (
        <p className="text-sm text-rose-400">
          {signing.declinedBy} declined to sign: {signing.declineReason}. Upload a new version and send it again.
        </p>
      )}
      {signing?.status === 'cancelled' && signing.cancelReason && (
        <p className="text-sm text-[color:var(--text-muted)]">The last signature request was cancelled: {signing.cancelReason}</p>
      )}
      {signed && signing?.via === 'outside' && signing.outsideReason && (
        <p className="text-sm text-[color:var(--text-muted)]">Signed outside {APP_NAME}: {signing.outsideReason}</p>
      )}

      {/* Signed outside Atrium */}
      {editable && (
        <details className="border-t border-[color:var(--border-subtle)] pt-3 text-sm">
          <summary className="cursor-pointer text-[color:var(--text-muted)]">Signed outside {APP_NAME}?</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input className={`${input} max-w-sm`} placeholder={`Why it was signed outside ${APP_NAME}`} value={outsideReason} onChange={(e) => setOutsideReason(e.target.value)} aria-label={`Why it was signed outside ${APP_NAME}`} />
            <label className={`btn-secondary rounded-lg px-3 py-2 text-sm ${outsideReason.trim() ? 'cursor-pointer' : 'opacity-50'}`}>
              Upload the signed PDF
              <input
                type="file"
                accept=".pdf"
                className="hidden"
                disabled={busy || !outsideReason.trim()}
                aria-label="Upload signed copy"
                onChange={(e) => {
                  void uploadVersion(e.target.files?.[0], true);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </details>
      )}

      {/* Audit trail */}
      {(signing?.events?.length ?? 0) > 0 && (
        <details className="border-t border-[color:var(--border-subtle)] pt-3 text-sm">
          <summary className="cursor-pointer text-[color:var(--text-muted)]">Signature trail</summary>
          <ul className="mt-2 space-y-1 text-xs" aria-label="Signature trail">
            {signing!.events.map((e, i) => (
              <li key={`${e.at}-${i}`} className="flex flex-wrap justify-between gap-2">
                <span>
                  {e.action}
                  {e.by ? ` by ${e.by}` : ''}
                  {e.detail ? `: ${e.detail}` : ''}
                </span>
                <span className="text-[color:var(--text-muted)] tabular-nums">
                  {when(e.at)}
                  {e.ip ? ` · ${e.ip}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {canManage && rule !== null && (
        <label className="flex items-center gap-2 border-t border-[color:var(--border-subtle)] pt-3 text-xs text-[color:var(--text-muted)]">
          <input
            type="checkbox"
            checked={rule}
            onChange={(e) => {
              const value = e.target.checked;
              void contractsApi.updateSettings({ requireSignatureToActivate: value }, token).then((r) => {
                if (r.success && r.data) setRule(r.data.requireSignatureToActivate);
                else setError(r.message ?? 'Could not change the rule');
              });
            }}
          />
          For every contract in this workspace: a draft becomes active only once signed (or with a copy signed outside {APP_NAME} and the reason).
        </label>
      )}
      {canManage && rule !== null && (
        <label className="flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
          <input
            type="checkbox"
            checked={amendmentRule}
            onChange={(e) => {
              const value = e.target.checked;
              void contractsApi.updateSettings({ requireSignedAmendments: value }, token).then((r) => {
                if (r.success && r.data) setAmendmentRule(Boolean(r.data.requireSignedAmendments));
                else setError(r.message ?? 'Could not change the rule');
              });
            }}
          />
          For every contract in this workspace: an amendment applies only once its document is signed by the contract's signers.
        </label>
      )}
    </div>
  );
}
