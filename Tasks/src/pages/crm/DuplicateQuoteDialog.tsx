/** Duplicate a quotation of any status into a new draft, optionally at one new hourly rate (AUT-371). */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { crmApi, type CrmQuote } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, TextInput } from '../../components/moduleKit';
import { todayIsoDate } from '../../lib/dateFormat';

const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The new validity keeps the old quote's length (issue date to valid until), else 30 days. */
function validityDays(q: Pick<CrmQuote, 'issueDate' | 'validUntil'>): number {
  if (!q.issueDate || !q.validUntil) return 30;
  const d = Math.round((Date.parse(String(q.validUntil)) - Date.parse(String(q.issueDate))) / 86_400_000);
  return d > 0 ? d : 30;
}

export default function DuplicateQuoteDialog({ quote, token, onClose }: { quote: CrmQuote; token: string; onClose: () => void }) {
  const navigate = useNavigate();
  const today = todayIsoDate();
  const [title, setTitle] = useState(quote.title ?? '');
  const [issueDate, setIssueDate] = useState(today);
  const [validUntil, setValidUntil] = useState(plusDays(today, validityDays(quote)));
  const [hourlyRate, setHourlyRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hourlyLines = (quote.lineItems ?? []).filter((l) => l.billingType === 'hourly').length;

  const save = async () => {
    setBusy(true);
    setError('');
    const res = await crmApi.duplicateQuote(quote._id, { title, issueDate, validUntil, ...(hourlyRate.trim() ? { hourlyRate: Number(hourlyRate) } : {}) }, token);
    setBusy(false);
    if (!res.success || !res.data) return setError(res.message ?? 'Could not duplicate the quotation');
    navigate(`/crm/quotes/${res.data._id}`);
  };

  return (
    <Modal
      title="Duplicate quotation"
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={() => void save()} disabled={busy || !issueDate}>
            {busy ? 'Duplicating…' : 'Create draft'}
          </PrimaryButton>
        </>
      }
    >
      <p className="text-[12px] text-[color:var(--text-muted)]">
        A new draft with the same customer, currency, discount and {quote.lineItems?.length ?? 0} lines. This quotation stays as it is.
      </p>
      <Field label="Title">
        <TextInput value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Issue date">
          <TextInput type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)} />
        </Field>
        <Field label="Valid until">
          <TextInput type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
        </Field>
      </div>
      {hourlyLines > 0 && (
        <Field label={`New hourly rate for the ${hourlyLines} hourly line${hourlyLines === 1 ? '' : 's'} (${quote.currency}), optional`}>
          <TextInput type="number" min={0} step="any" value={hourlyRate} placeholder="Keep each line's rate" onChange={(e) => setHourlyRate(e.target.value)} />
        </Field>
      )}
      {error && <p className="text-[12px] text-red-500">{error}</p>}
    </Modal>
  );
}
