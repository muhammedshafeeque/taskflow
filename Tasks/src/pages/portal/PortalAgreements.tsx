import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { absoluteApiUrl, customerContractsApi, type CustomerAgreementView, type CustomerAmendmentView } from '../../lib/api';

/** Portal: agreements sent to this customer user to sign (AUT-137). */

const STATUS: Record<string, string> = {
  sent: 'Waiting for signatures',
  partially_signed: 'Partly signed',
  signed: 'Signed',
  declined: 'Declined',
};

function href(url: string): string {
  return url.startsWith('http') ? url : absoluteApiUrl(url.replace(/^\/api/, ''));
}

function when(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

const ROUND: Record<string, string> = { ...STATUS, cancelled: 'No longer open' };

/** An amendment to this agreement sent to the signer (AUT-296): read it, then sign or decline. */
function AmendmentToSign({ contractId, amendment, token, onChange }: { contractId: string; amendment: CustomerAmendmentView; token: string; onChange: (a: CustomerAmendmentView) => void }) {
  const [typedName, setTypedName] = useState('');
  const [consent, setConsent] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function act(action: 'sign' | 'decline') {
    setBusy(true);
    setError('');
    const r =
      action === 'sign'
        ? await customerContractsApi.signAmendment(contractId, amendment._id, { typedName: typedName.trim(), consent }, token)
        : await customerContractsApi.declineAmendment(contractId, amendment._id, reason.trim(), token);
    setBusy(false);
    if (r.success && r.data) onChange(r.data);
    else setError(r.message ?? 'Something went wrong');
  }

  return (
    <section className="space-y-2 rounded-xl border border-[color:var(--border-subtle)] p-4" aria-label={`Amendment ${amendment.number}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="text-sm font-semibold">Amendment {amendment.number}</h3>
        <span className="text-xs text-[color:var(--text-muted)]">{ROUND[amendment.status] ?? amendment.status}</span>
      </div>
      <p className="whitespace-pre-wrap text-sm">{amendment.reason}</p>
      {amendment.document && (
        <p className="text-sm">
          <a href={href(amendment.status === 'signed' && amendment.signedCopyUrl ? amendment.signedCopyUrl : amendment.document.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            {amendment.status === 'signed' && amendment.signedCopyUrl ? 'Download the signed amendment' : `Open the amendment: ${amendment.document.originalName}`}
          </a>
        </p>
      )}
      {amendment.youSigned && amendment.status !== 'signed' && <p className="text-sm text-emerald-600">You signed this on {when(amendment.youSigned)}.</p>}
      {amendment.status === 'declined' && amendment.declineReason && <p className="text-sm text-rose-400">Declined: {amendment.declineReason}</p>}
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {amendment.yourTurn &&
        (declining ? (
          <div className="space-y-2">
            <textarea className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm" rows={2} placeholder="What should change before you can sign?" value={reason} onChange={(e) => setReason(e.target.value)} aria-label={`Reason for declining amendment ${amendment.number}`} />
            <div className="flex gap-2">
              <button type="button" className="rounded-lg border border-red-500/30 px-3 py-1.5 text-sm text-red-400" disabled={busy || !reason.trim()} onClick={() => void act('decline')}>
                Decline to sign
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setDeclining(false)}>
                Back
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <input className="w-full max-w-sm rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm" placeholder="Type your full name" value={typedName} onChange={(e) => setTypedName(e.target.value)} aria-label={`Your full name for amendment ${amendment.number}`} />
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={consent} onChange={(e) => setConsent(e.target.checked)} aria-label={`Agree to sign amendment ${amendment.number} electronically`} />
              <span>I agree to sign this amendment electronically, and the name above is my signature.</span>
            </label>
            <div className="flex gap-2">
              <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy || !consent || typedName.trim().length < 2} onClick={() => void act('sign')}>
                Sign amendment {amendment.number}
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setDeclining(true)}>
                Decline
              </button>
            </div>
          </div>
        ))}
    </section>
  );
}

function AgreementCard({ agreement, token, onChange }: { agreement: CustomerAgreementView; token: string; onChange: (a: CustomerAgreementView) => void }) {
  const [typedName, setTypedName] = useState('');
  const [consent, setConsent] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function act(action: 'sign' | 'decline') {
    setBusy(true);
    setError('');
    const r =
      action === 'sign'
        ? await customerContractsApi.sign(agreement._id, { typedName: typedName.trim(), consent }, token)
        : await customerContractsApi.decline(agreement._id, reason.trim(), token);
    setBusy(false);
    if (r.success && r.data) onChange(r.data);
    else setError(r.message ?? 'Something went wrong');
  }

  return (
    <article className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{agreement.title}</h2>
          <p className="text-sm text-[color:var(--text-muted)]">
            From {agreement.company}
            {agreement.sentAt ? ` · sent ${when(agreement.sentAt)}` : ''}
          </p>
        </div>
        <span className="rounded-full border border-[color:var(--border-subtle)] px-2.5 py-0.5 text-xs">{STATUS[agreement.status ?? ''] ?? agreement.status}</span>
      </div>
      {agreement.message && <p className="whitespace-pre-wrap text-sm">{agreement.message}</p>}
      {agreement.document && (
        <p className="text-sm">
          <a href={href(agreement.document.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            Open the agreement: {agreement.document.originalName}
          </a>
          <span className="text-[color:var(--text-muted)]"> (version {agreement.document.version})</span>
        </p>
      )}
      <ol className="space-y-1 text-sm" aria-label="Signers">
        {agreement.signers.map((s, i) => (
          <li key={`${s.name}-${i}`} className="flex flex-wrap justify-between gap-2">
            <span>
              {s.name} <span className="text-[color:var(--text-muted)]">· {s.side === 'customer' ? 'your side' : agreement.company}</span>
            </span>
            <span className="text-xs text-[color:var(--text-muted)]">{s.signedAt ? `Signed ${when(s.signedAt)}` : 'Not signed yet'}</span>
          </li>
        ))}
      </ol>
      {agreement.status === 'signed' && agreement.signedCopyUrl && (
        <p className="text-sm">
          <a href={href(agreement.signedCopyUrl)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            Download the signed agreement
          </a>
          <span className="text-[color:var(--text-muted)]"> (with the signature page and audit trail)</span>
        </p>
      )}
      {agreement.status === 'signed' && !agreement.signedCopyUrl && agreement.certificateUrl && (
        <p className="text-sm">
          <a href={href(agreement.certificateUrl)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            Download the signature certificate
          </a>
        </p>
      )}
      {agreement.status === 'declined' && agreement.declineReason && (
        <p className="text-sm text-rose-400">Declined: {agreement.declineReason}</p>
      )}
      {agreement.youSigned && agreement.status !== 'signed' && (
        <p className="text-sm text-emerald-600">You signed this on {when(agreement.youSigned)}. We'll let you know once everyone has signed.</p>
      )}
      {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
      {agreement.yourTurn &&
        (declining ? (
          <div className="space-y-2">
            <textarea
              className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm"
              rows={3}
              placeholder="What should change before you can sign?"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-label="Reason for declining"
            />
            <div className="flex gap-2">
              <button type="button" className="rounded-lg border border-red-500/30 px-3 py-1.5 text-sm text-red-400" disabled={busy || !reason.trim()} onClick={() => void act('decline')}>
                Decline to sign
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setDeclining(false)}>
                Back
              </button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              void act('sign');
            }}
          >
            <p className="text-sm font-medium">Read the agreement, then sign it here.</p>
            <input
              className="w-full max-w-sm rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm"
              placeholder="Type your full name"
              value={typedName}
              onChange={(e) => setTypedName(e.target.value)}
              aria-label="Your full name"
            />
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>I agree to sign this agreement electronically, and the name above is my signature.</span>
            </label>
            <div className="flex gap-2">
              <button type="submit" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy || !consent || typedName.trim().length < 2}>
                Sign
              </button>
              <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setDeclining(true)}>
                Decline
              </button>
            </div>
          </form>
        ))}
      {(agreement.amendments ?? []).map((am) => (
        <AmendmentToSign
          key={am._id}
          contractId={agreement._id}
          amendment={am}
          token={token}
          onChange={(next) => onChange({ ...agreement, amendments: (agreement.amendments ?? []).map((x) => (x._id === next._id ? next : x)) })}
        />
      ))}
    </article>
  );
}

export default function PortalAgreements() {
  const { id } = useParams<{ id?: string }>();
  const { token } = useAuth();
  const [agreements, setAgreements] = useState<CustomerAgreementView[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!token) return;
    let active = true;
    const load = async (): Promise<{ success: boolean; data?: CustomerAgreementView[]; message?: string }> => {
      if (!id) return customerContractsApi.list(token);
      const r = await customerContractsApi.get(id, token);
      return { success: r.success, message: r.message, data: r.data ? [r.data] : undefined };
    };
    void load().then((r) => {
      if (!active) return;
      if (r.success && r.data) setAgreements(r.data);
      else setError(r.message ?? 'Could not load your agreements');
    });
    return () => {
      active = false;
    };
  }, [token, id]);

  const replace = (a: CustomerAgreementView) => setAgreements((list) => (list ?? []).map((x) => (x._id === a._id ? a : x)));
  // An amendment waiting for this signer counts as waiting too (AUT-296).
  const mine = (a: CustomerAgreementView) => a.yourTurn || (a.amendments ?? []).some((x) => x.yourTurn);
  const waiting = (agreements ?? []).filter(mine);
  const rest = (agreements ?? []).filter((a) => !mine(a));

  return (
    <div className="p-4 md:p-8 animate-fade-in space-y-6 max-w-4xl">
      <div>
        {id && (
          <Link to="/portal/agreements" className="text-xs text-[color:var(--accent)] hover:underline">
            ← All agreements
          </Link>
        )}
        <h1 className="text-xl font-semibold">Agreements</h1>
        <p className="text-sm text-[color:var(--text-muted)] mt-1">Agreements we've sent you to sign, and the signed copies.</p>
      </div>
      {error ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-400">{error}</div>
      ) : agreements === null ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : agreements.length === 0 ? (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-12 text-center text-sm text-[color:var(--text-muted)]">No agreements to sign.</div>
      ) : (
        <>
          {waiting.length > 0 && <h2 className="text-sm font-semibold">Waiting for your signature</h2>}
          {waiting.map((a) => (
            <AgreementCard key={a._id} agreement={a} token={token!} onChange={replace} />
          ))}
          {rest.length > 0 && waiting.length > 0 && <h2 className="text-sm font-semibold pt-2">Other agreements</h2>}
          {rest.map((a) => (
            <AgreementCard key={a._id} agreement={a} token={token!} onChange={replace} />
          ))}
        </>
      )}
    </div>
  );
}
