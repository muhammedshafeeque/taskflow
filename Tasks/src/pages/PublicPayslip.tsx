import { useParams } from 'react-router-dom';
import { absoluteApiUrl } from '../lib/api';

/** AUT-189: the link a person who has left gets by email: download their payslip without signing in. */
export default function PublicPayslip() {
  const { token = '' } = useParams();
  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3 text-sm">
        <h1 className="text-lg font-semibold">Your payslip</h1>
        <p className="text-[color:var(--text-muted)]">The PDF is locked with the password the email describes. The link works for a limited time.</p>
        <a className="btn-primary inline-flex h-9 items-center px-4 rounded-lg" href={absoluteApiUrl(`/public/payslips/${encodeURIComponent(token)}`)}>
          Download payslip
        </a>
      </div>
    </div>
  );
}
