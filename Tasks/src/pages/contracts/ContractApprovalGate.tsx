import { useState } from 'react';
import { contractsApi, type CrmContract } from '../../lib/api';

/**
 * "Submit for approval" on a draft or expired contract when the approval chain applies to its terms (AUT-302),
 * so nobody has to try activating or sending it to find out. Shows the steps that apply.
 */
export function ContractApprovalGate({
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const gate = contract.approvalGate;
  if (!gate?.needed || (contract.status !== 'draft' && contract.status !== 'expired')) return null;
  if (gate.state === 'pending' || gate.state === 'approved') return null;

  async function submit() {
    setBusy(true);
    setError('');
    const r = await contractsApi.submitForApproval(contract._id, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not submit the contract for approval');
    const fresh = await contractsApi.get(contract._id, token);
    if (fresh.success && fresh.data) onChange(fresh.data);
  }

  return (
    <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-[13px] flex flex-wrap items-center justify-between gap-3" aria-label="Approval needed">
      <p>
        {gate.state === 'rejected' ? 'These terms were rejected. Change them, or submit them again.' : 'These terms need approval before the contract is activated or sent for signature'}
        {gate.steps.length ? <span className="text-[color:var(--text-muted)]"> · {gate.steps.join(', then ')}</span> : null}
      </p>
      {canManage && (
        <button type="button" className="btn-primary px-3 py-1.5 rounded-lg text-sm" disabled={busy} onClick={() => void submit()}>
          {busy ? 'Submitting…' : 'Submit for approval'}
        </button>
      )}
      {error && <p className="w-full text-sm text-red-500">{error}</p>}
    </div>
  );
}
