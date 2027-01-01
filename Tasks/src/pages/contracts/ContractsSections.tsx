import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import {
  contractsApi,
  crmApi,
  usersApi,
  type CrmAccount,
  type CrmContract,
  type CrmContractSupportPeriod,
  type SlaPolicy,
} from '../../lib/api';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import RecordLinksPanel from '../../components/RecordLinksPanel';
import ApprovalStatusPanel from '../../components/ApprovalStatusPanel';
import { ContractApprovalGate } from './ContractApprovalGate';
import ContractSigningPanel from './ContractSigningPanel';
import { ContractAmendmentsPanel, ContractStructurePanel } from './ContractChangesPanels';
import { ContractRenewalPanel } from './ContractRenewalPanel';
import { renewalHistoryText } from './renewalText';
import { ContractBillingPanel } from './ContractBillingPanel';
import { ContractObligationsPanel } from './ContractObligationsPanel';
import { ContractReviewPanel } from './ContractReviewPanel';
import { useLoad } from '../../lib/useLoad';
import { renewalTermsPayload } from './contractFormTerms';

function accountLabel(accountId: CrmContract['accountId']): string {
  if (accountId && typeof accountId === 'object') return accountId.name;
  return String(accountId ?? '—');
}

function accountIdOf(c: CrmContract): string {
  if (c.accountId && typeof c.accountId === 'object') return c.accountId._id;
  return String(c.accountId ?? '');
}

const money = (n: number, currency = 'USD') =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n || 0);

const moneyRate = (n: number, currency = 'USD') =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(n || 0);

type ContractKind = 'msa' | 'retainer' | 'amc' | 'hourly' | 'other';

type ContractFormState = {
  accountId: string;
  title: string;
  kind: ContractKind;
  value: number;
  currency: string;
  billingCycle: string;
  startDate: string;
  endDate: string;
  renewalDate: string;
  autoRenew: boolean;
  hoursIncluded: number;
  openingHoursUsed: number;
  billableOnly: boolean;
  hourlyRate: number;
  supportPeriod: CrmContractSupportPeriod | '';
  supportDurationMonths: number;
  prodReleaseDate: string;
  status: string;
  /** Needed when the status changes to cancelled (AUT-135). */
  cancelReason: string;
  notes: string;
  slaPolicyId: string;
  /** Renewal terms, set on create and edit too (AUT-299). Empty means none. */
  noticePeriodDays: string;
  renewalTermMonths: string;
  upliftPercent: string;
  renewalOwnerId: string;
  /** Agreement terms (AUT-304). Empty means none. */
  paymentTermsDays: string;
  liabilityCap: string;
  governingLaw: string;
};

/** The renewal and agreement terms of a contract, for the form. */
function renewalTermsOf(
  c: CrmContract
): Pick<ContractFormState, 'noticePeriodDays' | 'renewalTermMonths' | 'upliftPercent' | 'renewalOwnerId' | 'paymentTermsDays' | 'liabilityCap' | 'governingLaw'> {
  return {
    noticePeriodDays: c.noticePeriodDays != null ? String(c.noticePeriodDays) : '',
    renewalTermMonths: c.renewalTermMonths != null ? String(c.renewalTermMonths) : '',
    upliftPercent: c.upliftPercent != null ? String(c.upliftPercent) : '',
    renewalOwnerId: c.renewalOwnerId ? String(c.renewalOwnerId) : '',
    paymentTermsDays: c.paymentTermsDays != null ? String(c.paymentTermsDays) : '',
    liabilityCap: c.liabilityCap ?? '',
    governingLaw: c.governingLaw ?? '',
  };
}

/** Workspace people for the renewal owner. */
function usePeople(token: string | null) {
  const [people, setPeople] = useState<Array<{ _id: string; name: string }>>([]);
  useEffect(() => {
    if (!token) return;
    void usersApi.list(1, 100, token).then((res) => {
      if (res.success && res.data) setPeople((res.data.data ?? []).map((u) => ({ _id: u._id, name: u.name || u.email })));
    });
  }, [token]);
  return people;
}

const emptyForm = (kind: ContractFormState['kind']): ContractFormState => ({
  accountId: '',
  title: '',
  kind,
  value: 0,
  currency: 'USD',
  billingCycle: kind === 'msa' ? 'annual' : 'monthly',
  startDate: new Date().toISOString().slice(0, 10),
  endDate: '',
  renewalDate: '',
  autoRenew: false,
  hoursIncluded: kind === 'retainer' || kind === 'amc' ? 40 : 0,
  openingHoursUsed: 0,
  billableOnly: false,
  hourlyRate: kind === 'hourly' ? 0 : 0,
  supportPeriod: kind === 'hourly' ? 'lifelong_with_payment' : '',
  supportDurationMonths: 6,
  prodReleaseDate: '',
  status: 'active',
  cancelReason: '',
  notes: '',
  slaPolicyId: '',
  noticePeriodDays: '',
  renewalTermMonths: '',
  upliftPercent: '',
  renewalOwnerId: '',
  paymentTermsDays: '',
  liabilityCap: '',
  governingLaw: '',
});

function supportPeriodLabel(period?: CrmContractSupportPeriod | string): string {
  switch (period) {
    case 'lifelong_with_payment':
      return 'Lifelong with payment';
    case 'from_prod_release':
      return 'From prod release';
    case 'from_last_invoice':
      return 'From last invoice';
    default:
      return '—';
  }
}

function supportSummary(c: CrmContract): string {
  if (c.kind !== 'hourly') return '—';
  if (c.supportPeriod === 'lifelong_with_payment') return supportPeriodLabel(c.supportPeriod);
  const months = c.supportDurationMonths != null ? `${c.supportDurationMonths} mo` : '';
  return [supportPeriodLabel(c.supportPeriod), months].filter(Boolean).join(' · ');
}

function supportEndLabel(c: CrmContract): string {
  if (c.kind !== 'hourly') return '—';
  if (c.supportEndsAt) return new Date(c.supportEndsAt).toLocaleDateString();
  return c.supportNote || '—';
}

function useAccounts(token: string | null) {
  const [accounts, setAccounts] = useState<CrmAccount[]>([]);
  useEffect(() => {
    if (!token) return;
    crmApi.listAccounts(token).then((res) => {
      if (!res.success || !res.data) return;
      const raw = res.data as CrmAccount[] | { data: CrmAccount[] };
      setAccounts(Array.isArray(raw) ? raw : raw.data ?? []);
    });
  }, [token]);
  return accounts;
}

function ContractModal({
  open,
  title,
  form,
  setForm,
  accounts,
  slaPolicies,
  people = [],
  showHours,
  showHourly,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  form: ContractFormState;
  setForm: (fn: (f: ContractFormState) => ContractFormState) => void;
  accounts: CrmAccount[];
  slaPolicies: SlaPolicy[];
  people?: Array<{ _id: string; name: string }>;
  showHours?: boolean;
  showHourly?: boolean;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  if (!open) return null;
  const isHourly = showHourly || form.kind === 'hourly';
  const needsDuration =
    form.supportPeriod === 'from_prod_release' || form.supportPeriod === 'from_last_invoice';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form
        onSubmit={onSubmit}
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3 shadow-xl"
      >
        <h2 className="text-lg font-semibold">{title}</h2>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Account
          <select
            className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
            value={form.accountId}
            onChange={(e) => setForm((f) => ({ ...f, accountId: e.target.value }))}
            required
          >
            <option value="">Select account</option>
            {accounts.map((a) => (
              <option key={a._id} value={a._id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Title
          <input
            className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
            value={form.title}
            onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
            required
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Kind
            <select
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.kind}
              onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as ContractFormState['kind'] }))}
            >
              <option value="msa">MSA</option>
              <option value="retainer">Retainer</option>
              <option value="amc">AMC</option>
              <option value="hourly">Hourly</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Status
            <select
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.status}
              onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))}
            >
              <option value="draft">Draft</option>
              <option value="active">Active</option>
              <option value="expired">Expired</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </label>
          {form.status === 'cancelled' && (
            <label className="block text-xs text-[color:var(--text-muted)] col-span-2">
              Reason for cancelling
              <input
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.cancelReason}
                onChange={(e) => setForm((f) => ({ ...f, cancelReason: e.target.value }))}
                placeholder="Why the contract is cancelled"
              />
            </label>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Value
            <input
              type="number"
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.value}
              onChange={(e) => setForm((f) => ({ ...f, value: Number(e.target.value) }))}
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Billing cycle
            <select
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.billingCycle}
              onChange={(e) => setForm((f) => ({ ...f, billingCycle: e.target.value }))}
            >
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="annual">Annual</option>
              <option value="one_time">One-time</option>
            </select>
          </label>
        </div>
        {isHourly && (
          <>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Hourly rate
              <input
                type="number"
                min={0.01}
                step="0.01"
                required
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.hourlyRate}
                onChange={(e) => setForm((f) => ({ ...f, hourlyRate: Number(e.target.value) }))}
              />
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Support period
              <select
                required
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.supportPeriod}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    supportPeriod: e.target.value as CrmContractSupportPeriod,
                  }))
                }
              >
                <option value="lifelong_with_payment">Lifelong with payment</option>
                <option value="from_prod_release">Up to N months from prod release</option>
                <option value="from_last_invoice">Up to N months from last invoice</option>
              </select>
            </label>
            {needsDuration && (
              <label className="block text-xs text-[color:var(--text-muted)]">
                Support duration (months)
                <input
                  type="number"
                  min={1}
                  required
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.supportDurationMonths}
                  onChange={(e) => setForm((f) => ({ ...f, supportDurationMonths: Number(e.target.value) }))}
                />
              </label>
            )}
            {form.supportPeriod === 'from_prod_release' && (
              <label className="block text-xs text-[color:var(--text-muted)]">
                Prod release date
                <input
                  type="date"
                  required
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.prodReleaseDate}
                  onChange={(e) => setForm((f) => ({ ...f, prodReleaseDate: e.target.value }))}
                />
              </label>
            )}
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Start
            <input
              type="date"
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.startDate}
              onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))}
              required
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            End
            <input
              type="date"
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.endDate}
              onChange={(e) => setForm((f) => ({ ...f, endDate: e.target.value }))}
            />
          </label>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal date
            <input
              type="date"
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.renewalDate}
              onChange={(e) => setForm((f) => ({ ...f, renewalDate: e.target.value }))}
            />
          </label>
          <label className="flex items-center gap-2 text-sm mt-6">
            <input
              type="checkbox"
              checked={form.autoRenew}
              onChange={(e) => setForm((f) => ({ ...f, autoRenew: e.target.checked }))}
            />
            Auto-renew
          </label>
        </div>
        <fieldset className="grid grid-cols-2 gap-3" aria-label="Renewal terms">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Notice period (days)
            <input
              type="number"
              min={0}
              max={3650}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.noticePeriodDays}
              placeholder="None"
              onChange={(e) => setForm((f) => ({ ...f, noticePeriodDays: e.target.value }))}
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal term (months)
            <input
              type="number"
              min={1}
              max={120}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.renewalTermMonths}
              placeholder="Same as now"
              onChange={(e) => setForm((f) => ({ ...f, renewalTermMonths: e.target.value }))}
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Price change on renewal (%)
            <input
              type="number"
              step="0.1"
              min={-100}
              max={1000}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.upliftPercent}
              placeholder="0"
              onChange={(e) => setForm((f) => ({ ...f, upliftPercent: e.target.value }))}
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Renewal owner
            <select
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.renewalOwnerId}
              onChange={(e) => setForm((f) => ({ ...f, renewalOwnerId: e.target.value }))}
            >
              <option value="">Account owner</option>
              {form.renewalOwnerId && !people.some((p) => p._id === form.renewalOwnerId) && <option value={form.renewalOwnerId}>Current owner</option>}
              {people.map((p) => (
                <option key={p._id} value={p._id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </fieldset>
        <fieldset className="grid grid-cols-2 gap-3" aria-label="Agreement terms">
          <label className="block text-xs text-[color:var(--text-muted)]">
            Payment terms (days)
            <input
              type="number"
              min={0}
              max={365}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.paymentTermsDays}
              placeholder="None"
              onChange={(e) => setForm((f) => ({ ...f, paymentTermsDays: e.target.value }))}
            />
          </label>
          <label className="block text-xs text-[color:var(--text-muted)]">
            Governing law
            <input
              maxLength={200}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.governingLaw}
              placeholder="e.g. Laws of India"
              onChange={(e) => setForm((f) => ({ ...f, governingLaw: e.target.value }))}
            />
          </label>
          <label className="col-span-2 block text-xs text-[color:var(--text-muted)]">
            Liability cap
            <input
              maxLength={500}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.liabilityCap}
              placeholder="e.g. Fees paid in the last 12 months"
              onChange={(e) => setForm((f) => ({ ...f, liabilityCap: e.target.value }))}
            />
          </label>
        </fieldset>
        {showHours && (
          <label className="block text-xs text-[color:var(--text-muted)]">
            Hours included
            <input
              type="number"
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.hoursIncluded}
              onChange={(e) => setForm((f) => ({ ...f, hoursIncluded: Number(e.target.value) }))}
            />
          </label>
        )}
        {showHours && (
          <label className="block text-xs text-[color:var(--text-muted)]">
            Hours already used before tracking (first period)
            <input
              type="number"
              min={0}
              className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
              value={form.openingHoursUsed}
              onChange={(e) => setForm((f) => ({ ...f, openingHoursUsed: Number(e.target.value) }))}
            />
          </label>
        )}
        {showHours && (
          <label className="flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
            <input
              type="checkbox"
              checked={form.billableOnly}
              onChange={(e) => setForm((f) => ({ ...f, billableOnly: e.target.checked }))}
            />
            Count billable time only
          </label>
        )}
        <label className="block text-xs text-[color:var(--text-muted)]">
          Linked SLA
          <select
            className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
            value={form.slaPolicyId}
            onChange={(e) => setForm((f) => ({ ...f, slaPolicyId: e.target.value }))}
          >
            <option value="">None</option>
            {slaPolicies.map((p) => (
              <option key={p._id} value={p._id}>
                {p.name}
                {!p.enabled ? ' (disabled)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-[color:var(--text-muted)]">
          Notes
          <textarea
            className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
            rows={2}
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
          />
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm">
            Save
          </button>
        </div>
      </form>
    </div>
  );
}

function ContractsListPage({
  title,
  subtitle,
  kinds,
  defaultKind,
  showHours,
  showHourly,
  managePerms,
}: {
  title: string;
  subtitle: string;
  kinds?: ContractKind[];
  defaultKind: ContractFormState['kind'];
  showHours?: boolean;
  showHourly?: boolean;
  managePerms: string[];
}) {
  const { token, user } = useAuth();
  const canManage = canAny(user, ...managePerms, 'taskflow.crm.contract.create', 'taskflow.crm.contract.update');
  const canDelete = canAny(user, ...managePerms, 'taskflow.crm.contract.delete');
  const accounts = useAccounts(token);
  const people = usePeople(token);
  const [rows, setRows] = useState<CrmContract[]>([]);
  const [slaPolicies, setSlaPolicies] = useState<SlaPolicy[]>([]);
  const [modal, setModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ContractFormState>(() => emptyForm(defaultKind));
  const [burn, setBurn] = useState<{ id: string; percentUsed: number; hoursUsed: number; hoursRemaining: number } | null>(
    null
  );

  const { reload: load } = useLoad(!token ? null : `${token}`, async (active) => {
    if (!token) return;
    const loads =
      kinds && kinds.length > 1
        ? Promise.all(kinds.map((kind) => contractsApi.list(token, { kind }))).then((results) => {
            const map = new Map<string, CrmContract>();
            for (const res of results) {
              if (res.success && res.data) {
                for (const row of res.data as CrmContract[]) map.set(row._id, row);
              }
            }
            return [...map.values()];
          })
        : contractsApi.list(token, kinds?.[0] ? { kind: kinds[0] } : undefined).then((res) =>
            res.success && res.data ? (res.data as CrmContract[]) : []
          );

    const [list, sla] = await Promise.all([loads, contractsApi.listSla(token)]);
    if (!active()) return;
    setRows(list);
    if (sla.success && sla.data) setSlaPolicies(sla.data as SlaPolicy[]);
  });

  function openCreate() {
    setEditingId(null);
    setForm({
      ...emptyForm(defaultKind),
      accountId: accounts[0]?._id ?? '',
    });
    setModal(true);
  }

  function openEdit(c: CrmContract) {
    setEditingId(c._id);
    setForm({
      accountId: accountIdOf(c),
      title: c.title,
      kind: (c.kind as ContractFormState['kind']) ?? defaultKind,
      value: c.value ?? 0,
      currency: c.currency ?? 'USD',
      billingCycle: c.billingCycle ?? 'monthly',
      startDate: c.startDate ? c.startDate.slice(0, 10) : new Date().toISOString().slice(0, 10),
      endDate: c.endDate ? c.endDate.slice(0, 10) : '',
      renewalDate: c.renewalDate ? c.renewalDate.slice(0, 10) : '',
      autoRenew: Boolean(c.autoRenew),
      hoursIncluded: c.hoursIncluded ?? 0,
      openingHoursUsed: c.openingHoursUsed ?? 0,
      billableOnly: Boolean(c.billableOnly),
      hourlyRate: c.hourlyRate ?? 0,
      supportPeriod: c.supportPeriod ?? (defaultKind === 'hourly' ? 'lifelong_with_payment' : ''),
      supportDurationMonths: c.supportDurationMonths ?? 6,
      prodReleaseDate: c.prodReleaseDate ? c.prodReleaseDate.slice(0, 10) : '',
      status: c.status ?? 'active',
      cancelReason: c.cancelReason ?? '',
      notes: c.notes ?? '',
      slaPolicyId: typeof c.slaPolicyId === 'object' && c.slaPolicyId ? c.slaPolicyId._id : String(c.slaPolicyId ?? ''),
      ...renewalTermsOf(c),
    });
    setModal(true);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!token || !form.accountId || !form.title.trim()) return;
    const isHourly = showHourly || form.kind === 'hourly';
    const payload: Record<string, unknown> = {
      accountId: form.accountId,
      title: form.title.trim(),
      kind: form.kind,
      value: Number(form.value) || 0,
      currency: form.currency,
      billingCycle: form.billingCycle,
      startDate: form.startDate,
      endDate: form.endDate || undefined,
      renewalDate: form.renewalDate || form.endDate || undefined,
      autoRenew: form.autoRenew,
      hoursIncluded: showHours ? form.hoursIncluded || undefined : undefined,
      openingHoursUsed: showHours ? Number(form.openingHoursUsed) || 0 : undefined,
      billableOnly: showHours ? form.billableOnly : undefined,
      status: form.status,
      cancelReason: form.status === 'cancelled' ? form.cancelReason.trim() || undefined : undefined,
      notes: form.notes.trim() || undefined,
      slaPolicyId: form.slaPolicyId || undefined,
      ...renewalTermsPayload(form, Boolean(editingId)),
    };
    if (isHourly) {
      payload.hourlyRate = Number(form.hourlyRate);
      payload.supportPeriod = form.supportPeriod || 'lifelong_with_payment';
      if (form.supportPeriod === 'from_prod_release' || form.supportPeriod === 'from_last_invoice') {
        payload.supportDurationMonths = Number(form.supportDurationMonths) || undefined;
      }
      if (form.supportPeriod === 'from_prod_release') {
        payload.prodReleaseDate = form.prodReleaseDate || undefined;
      }
    }
    if (editingId) await contractsApi.update(editingId, payload, token);
    else await contractsApi.create(payload as { startDate: string; accountId: string }, token);
    setModal(false);
    load();
  }

  async function remove(id: string) {
    if (!token || !canDelete) return;
    if (!confirm('Delete this contract?')) return;
    await contractsApi.remove(id, token);
    load();
  }

  async function showBurn(id: string) {
    if (!token) return;
    const res = await contractsApi.burnDown(id, token);
    if (res.success && res.data) {
      const d = res.data as { percentUsed: number; hoursUsed: number; hoursRemaining: number };
      setBurn({ id, ...d });
    }
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/contracts" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">{title}</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">{subtitle}</p>
        </div>
        {canManage && (
          <button
            type="button"
            className="btn-primary px-4 py-2 rounded-lg text-sm"
            disabled={accounts.length === 0}
            onClick={openCreate}
            title={accounts.length === 0 ? 'Create a CRM account first' : undefined}
          >
            Add agreement
          </button>
        )}
      </div>

      {accounts.length === 0 && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          No CRM accounts yet. <Link to="/crm/accounts" className="underline">Create an account</Link> before adding contracts.
        </p>
      )}

      <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Title</th>
              <th className="text-left px-4 py-3 font-medium">Account</th>
              {showHourly ? (
                <>
                  <th className="text-right px-4 py-3 font-medium">Rate</th>
                  <th className="text-left px-4 py-3 font-medium">Support</th>
                  <th className="text-left px-4 py-3 font-medium">Support ends</th>
                </>
              ) : (
                <>
                  <th className="text-left px-4 py-3 font-medium">Kind</th>
                  <th className="text-right px-4 py-3 font-medium">Value</th>
                </>
              )}
              <th className="text-left px-4 py-3 font-medium">Status</th>
              <th className="text-left px-4 py-3 font-medium">Renewal</th>
              <th className="text-right px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="px-4 py-3 font-medium">
                  <Link to={`/contracts/${c._id}`} className="text-[color:var(--accent)] hover:underline">
                    {c.title}
                  </Link>
                </td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">{accountLabel(c.accountId)}</td>
                {showHourly ? (
                  <>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {c.hourlyRate != null ? `${moneyRate(c.hourlyRate, c.currency)}/h` : '—'}
                    </td>
                    <td className="px-4 py-3 text-[color:var(--text-muted)]">{supportSummary(c)}</td>
                    <td className="px-4 py-3 text-[color:var(--text-muted)]">{supportEndLabel(c)}</td>
                  </>
                ) : (
                  <>
                    <td className="px-4 py-3 uppercase text-[11px]">{c.kind ?? 'other'}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{money(c.value, c.currency)}</td>
                  </>
                )}
                <td className="px-4 py-3 capitalize">{c.status}</td>
                <td className="px-4 py-3 text-[color:var(--text-muted)]">
                  {c.renewalDate ? new Date(c.renewalDate).toLocaleDateString() : '—'}
                  {c.autoRenew ? ' · auto' : ''}
                </td>
                <td className="px-4 py-3 text-right space-x-2">
                  {showHours && (
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => showBurn(c._id)}>
                      Burn-down
                    </button>
                  )}
                  {canManage && (
                    <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => openEdit(c)}>
                      Edit
                    </button>
                  )}
                  {canDelete && (
                    <button type="button" className="text-xs text-red-400 hover:underline" onClick={() => remove(c._id)}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={showHourly ? 8 : 7} className="px-4 py-10 text-center text-[color:var(--text-muted)]">
                  No agreements in this view yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {burn && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 text-sm flex justify-between gap-4">
          <span>
            Burn-down: <strong>{burn.hoursUsed}h</strong> used, <strong>{burn.hoursRemaining}h</strong> remaining (
            {burn.percentUsed}%)
          </span>
          <button type="button" className="text-xs text-[color:var(--text-muted)]" onClick={() => setBurn(null)}>
            Dismiss
          </button>
        </div>
      )}

      <ContractModal
        open={modal}
        title={editingId ? 'Edit agreement' : 'New agreement'}
        form={form}
        setForm={setForm}
        accounts={accounts}
        slaPolicies={slaPolicies}
        people={people}
        showHours={showHours}
        showHourly={showHourly}
        onClose={() => setModal(false)}
        onSubmit={save}
      />
    </div>
  );
}

export function ContractsMsas() {
  return (
    <ContractsListPage
      title="MSAs"
      subtitle="Master service agreements and commercial frameworks by customer."
      kinds={['msa']}
      defaultKind="msa"
      managePerms={['taskflow.contracts.msa.manage']}
    />
  );
}

export function ContractsRetainers() {
  return (
    <ContractsListPage
      title="Retainers & AMC"
      subtitle="Hour blocks, managed services, and utilization burn-down."
      kinds={['retainer', 'amc']}
      defaultKind="retainer"
      showHours
      managePerms={['taskflow.contracts.retainer.manage']}
    />
  );
}

export function ContractsHourly() {
  return (
    <ContractsListPage
      title="Hourly"
      subtitle="Hourly charge agreements with rate and support coverage windows."
      kinds={['hourly']}
      defaultKind="hourly"
      showHourly
      managePerms={[]}
    />
  );
}

export function ContractsRenewals() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.contracts.renewal.manage', 'taskflow.crm.contract.update');
  const [rows, setRows] = useState<CrmContract[]>([]);
  const [days, setDays] = useState(90);
  // Taken once: render must not read the clock (AUT-69).
  const [now] = useState(() => Date.now());

  const { reload: load } = useLoad(!token ? null : `${token}|${days}`, async (active) => {
    if (!token) return;
    await contractsApi.list(token, { status: 'active', renewingWithinDays: days }).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setRows(res.data as CrmContract[]);
    });
  });

  async function markRenewed(c: CrmContract) {
    if (!token || !canManage) return;
    const base = c.renewalDate ? new Date(c.renewalDate) : new Date();
    const next = new Date(base);
    next.setFullYear(next.getFullYear() + 1);
    await contractsApi.update(
      c._id,
      {
        renewalDate: next.toISOString().slice(0, 10),
        endDate: next.toISOString().slice(0, 10),
        status: 'active',
      },
      token
    );
    load();
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/contracts" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">Renewals</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">
            Active contracts with renewal dates in the selected window.
          </p>
        </div>
        <select
          className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-sm"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        >
          <option value={30}>Next 30 days</option>
          <option value={60}>Next 60 days</option>
          <option value={90}>Next 90 days</option>
          <option value={180}>Next 180 days</option>
        </select>
      </div>

      <div className="rounded-xl border border-[color:var(--border-subtle)] overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-[color:var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Title</th>
              <th className="text-left px-4 py-3 font-medium">Account</th>
              <th className="text-left px-4 py-3 font-medium">Kind</th>
              <th className="text-right px-4 py-3 font-medium">Value</th>
              <th className="text-left px-4 py-3 font-medium">Renewal</th>
              <th className="text-right px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => {
              const daysLeft = c.renewalDate
                ? Math.ceil((new Date(c.renewalDate).getTime() - now) / (24 * 60 * 60 * 1000))
                : null;
              return (
                <tr key={c._id} className="border-t border-[color:var(--border-subtle)]">
                  <td className="px-4 py-3 font-medium">
                    <Link to={`/contracts/${c._id}`} className="text-[color:var(--accent)] hover:underline">
                      {c.title}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-[color:var(--text-muted)]">{accountLabel(c.accountId)}</td>
                  <td className="px-4 py-3 uppercase text-[11px]">{c.kind ?? 'other'}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{money(c.value, c.currency)}</td>
                  <td className="px-4 py-3">
                    {c.renewalDate ? new Date(c.renewalDate).toLocaleDateString() : '—'}
                    {daysLeft != null && (
                      <span
                        className={`ml-2 text-[11px] ${
                          daysLeft <= 30 ? 'text-amber-600 dark:text-amber-400' : 'text-[color:var(--text-muted)]'
                        }`}
                      >
                        ({daysLeft}d)
                      </span>
                    )}
                    {c.autoRenew ? <span className="ml-1 text-[11px] text-[color:var(--text-muted)]">auto</span> : null}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {canManage && (
                      <button
                        type="button"
                        className="text-xs text-[color:var(--accent)] hover:underline"
                        onClick={() => markRenewed(c)}
                      >
                        Roll +1 year
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-[color:var(--text-muted)]">
                  No renewals in this window.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ContractsSlas() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.contracts.sla.manage', 'taskflow.crm.contract.update');
  const [policies, setPolicies] = useState<SlaPolicy[]>([]);
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({
    name: '',
    firstResponseMinutes: 60,
    resolutionMinutes: 480,
    priority: 'normal',
  });

  const { reload: load } = useLoad(!token ? null : `${token}`, async (active) => {
    if (!token) return;
    await contractsApi.listSla(token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setPolicies(res.data as SlaPolicy[]);
    });
  });

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!token || !form.name.trim()) return;
    await contractsApi.createSla(
      {
        name: form.name.trim(),
        enabled: true,
        targets: [
          {
            priority: form.priority,
            firstResponseMinutes: form.firstResponseMinutes,
            resolutionMinutes: form.resolutionMinutes,
          },
        ],
      },
      token
    );
    setModal(false);
    setForm({ name: '', firstResponseMinutes: 60, resolutionMinutes: 480, priority: 'normal' });
    load();
  }

  async function toggle(p: SlaPolicy) {
    if (!token || !canManage) return;
    await contractsApi.updateSla(p._id, { enabled: !p.enabled }, token);
    load();
  }

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link to="/contracts" className="text-xs text-[color:var(--accent)] hover:underline">
            ← Dashboard
          </Link>
          <h1 className="text-xl font-semibold mt-1">SLAs</h1>
          <p className="text-[13px] text-[color:var(--text-muted)]">
            Service level targets used by contracts and the Service Desk.
          </p>
        </div>
        {canManage && (
          <button type="button" className="btn-primary px-4 py-2 rounded-lg text-sm" onClick={() => setModal(true)}>
            Add SLA policy
          </button>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {policies.map((p) => (
          <div key={p._id} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="font-medium">{p.name}</h2>
                <p className="text-[11px] text-[color:var(--text-muted)] mt-0.5">{p.enabled ? 'Enabled' : 'Disabled'}</p>
              </div>
              {canManage && (
                <button type="button" className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => toggle(p)}>
                  {p.enabled ? 'Disable' : 'Enable'}
                </button>
              )}
            </div>
            <ul className="mt-3 space-y-1 text-sm text-[color:var(--text-muted)]">
              {(p.targets ?? []).map((t, i) => (
                <li key={i}>
                  <span className="capitalize text-[color:var(--text-primary)]">{t.priority}</span>
                  {' — '}
                  first response {t.firstResponseMinutes}m · resolve {t.resolutionMinutes}m
                </li>
              ))}
              {(p.targets ?? []).length === 0 && <li>No targets configured.</li>}
            </ul>
          </div>
        ))}
        {policies.length === 0 && (
          <div className="col-span-full rounded-xl border border-dashed border-[color:var(--border-subtle)] p-10 text-center text-sm text-[color:var(--text-muted)]">
            No SLA policies yet.
          </div>
        )}
      </div>

      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <form
            onSubmit={create}
            className="w-full max-w-md rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-6 space-y-3"
          >
            <h2 className="text-lg font-semibold">New SLA policy</h2>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Name
              <input
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
            </label>
            <label className="block text-xs text-[color:var(--text-muted)]">
              Priority
              <select
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                value={form.priority}
                onChange={(e) => setForm((f) => ({ ...f, priority: e.target.value }))}
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[color:var(--text-muted)]">
                First response (min)
                <input
                  type="number"
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.firstResponseMinutes}
                  onChange={(e) => setForm((f) => ({ ...f, firstResponseMinutes: Number(e.target.value) }))}
                />
              </label>
              <label className="block text-xs text-[color:var(--text-muted)]">
                Resolution (min)
                <input
                  type="number"
                  className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm"
                  value={form.resolutionMinutes}
                  onChange={(e) => setForm((f) => ({ ...f, resolutionMinutes: Number(e.target.value) }))}
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" className="px-3 py-2 text-sm rounded-lg border border-[color:var(--border-subtle)]" onClick={() => setModal(false)}>
                Cancel
              </button>
              <button type="submit" className="btn-primary px-4 py-2 rounded-lg text-sm">
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function fmtDate(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
}

function slaName(c: CrmContract): string {
  if (c.slaPolicyId && typeof c.slaPolicyId === 'object') return c.slaPolicyId.name;
  return c.slaPolicyId ? String(c.slaPolicyId) : 'None';
}

function listPathForKind(kind?: string): string {
  if (kind === 'hourly') return '/contracts/hourly';
  if (kind === 'retainer' || kind === 'amc') return '/contracts/retainers';
  if (kind === 'msa') return '/contracts/msas';
  return '/contracts';
}

function managePermsFor(kind?: string): string[] {
  if (kind === 'msa') return ['taskflow.contracts.msa.manage'];
  if (kind === 'retainer' || kind === 'amc') return ['taskflow.contracts.retainer.manage'];
  return [];
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">{label}</p>
      <div className="mt-1 text-sm">{children}</div>
    </div>
  );
}

export function ContractsAgreementDetail() {
  const { id } = useParams<{ id: string }>();
  const { token, user } = useAuth();
  const accounts = useAccounts(token);
  const people = usePeople(token);
  const [contract, setContract] = useState<CrmContract | null>(null);
  // Editing follows the contract's type: MSA or retainer rights for those, CRM contract rights for any (AUT-133).
  const canManage = canAny(user, ...managePermsFor(contract?.kind), 'taskflow.crm.contract.update');
  const [slaPolicies, setSlaPolicies] = useState<SlaPolicy[]>([]);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState<ContractFormState>(() => emptyForm('hourly'));

  const { loading, reload: load } = useLoad((!token || !id) ? null : `${token}|${id}`, async (active) => {
    if (!token || !id) return;
    setError('');
    await contractsApi.get(id, token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setContract(res.data as CrmContract);
      else setError((res as { message?: string }).message ?? 'Agreement not found');
    });
    contractsApi.listSla(token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) setSlaPolicies(res.data as SlaPolicy[]);
    });
  });

  function openEdit() {
    if (!contract) return;
    setForm({
      accountId: accountIdOf(contract),
      title: contract.title,
      kind: (contract.kind as ContractFormState['kind']) ?? 'other',
      value: contract.value ?? 0,
      currency: contract.currency ?? 'USD',
      billingCycle: contract.billingCycle ?? 'monthly',
      startDate: contract.startDate ? contract.startDate.slice(0, 10) : new Date().toISOString().slice(0, 10),
      endDate: contract.endDate ? contract.endDate.slice(0, 10) : '',
      renewalDate: contract.renewalDate ? contract.renewalDate.slice(0, 10) : '',
      autoRenew: Boolean(contract.autoRenew),
      hoursIncluded: contract.hoursIncluded ?? 0,
      openingHoursUsed: contract.openingHoursUsed ?? 0,
      billableOnly: Boolean(contract.billableOnly),
      hourlyRate: contract.hourlyRate ?? 0,
      supportPeriod: contract.supportPeriod ?? (contract.kind === 'hourly' ? 'lifelong_with_payment' : ''),
      supportDurationMonths: contract.supportDurationMonths ?? 6,
      prodReleaseDate: contract.prodReleaseDate ? contract.prodReleaseDate.slice(0, 10) : '',
      status: contract.status ?? 'active',
      cancelReason: contract.cancelReason ?? '',
      notes: contract.notes ?? '',
      slaPolicyId:
        typeof contract.slaPolicyId === 'object' && contract.slaPolicyId
          ? contract.slaPolicyId._id
          : String(contract.slaPolicyId ?? ''),
      ...renewalTermsOf(contract),
    });
    setModal(true);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!token || !contract || !form.accountId || !form.title.trim()) return;
    const isHourly = form.kind === 'hourly';
    const payload: Record<string, unknown> = {
      accountId: form.accountId,
      title: form.title.trim(),
      kind: form.kind,
      value: Number(form.value) || 0,
      currency: form.currency,
      billingCycle: form.billingCycle,
      startDate: form.startDate,
      endDate: form.endDate || undefined,
      renewalDate: form.renewalDate || form.endDate || undefined,
      autoRenew: form.autoRenew,
      hoursIncluded: form.kind === 'retainer' || form.kind === 'amc' ? form.hoursIncluded || undefined : undefined,
      openingHoursUsed: form.kind === 'retainer' || form.kind === 'amc' ? Number(form.openingHoursUsed) || 0 : undefined,
      billableOnly: form.kind === 'retainer' || form.kind === 'amc' ? form.billableOnly : undefined,
      status: form.status,
      cancelReason: form.status === 'cancelled' ? form.cancelReason.trim() || undefined : undefined,
      notes: form.notes.trim() || undefined,
      slaPolicyId: form.slaPolicyId || undefined,
      ...renewalTermsPayload(form, true),
    };
    if (isHourly) {
      payload.hourlyRate = Number(form.hourlyRate);
      payload.supportPeriod = form.supportPeriod || 'lifelong_with_payment';
      if (form.supportPeriod === 'from_prod_release' || form.supportPeriod === 'from_last_invoice') {
        payload.supportDurationMonths = Number(form.supportDurationMonths) || undefined;
      }
      if (form.supportPeriod === 'from_prod_release') {
        payload.prodReleaseDate = form.prodReleaseDate || undefined;
      }
    }
    const res = await contractsApi.update(contract._id, payload, token);
    if (!res.success) return;
    setModal(false);
    load();
  }

  const backTo = listPathForKind(contract?.kind);

  if (loading) {
    return <ModuleLoader label="Loading agreement…" />;
  }

  if (error || !contract) {
    return (
      <div className="p-8 space-y-3">
        <Link to="/contracts" className="text-xs text-[color:var(--accent)] hover:underline">
          ← Dashboard
        </Link>
        <p className="text-sm text-red-400">{error || 'Agreement not found'}</p>
      </div>
    );
  }

  const isHourly = contract.kind === 'hourly';

  return (
    <div className="p-8 animate-fade-in w-full px-4 sm:px-6 lg:px-8 space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to={backTo} className="text-xs text-[color:var(--accent)] hover:underline">
            ← {isHourly ? 'Hourly' : contract.kind === 'msa' ? 'MSAs' : contract.kind === 'retainer' || contract.kind === 'amc' ? 'Retainers & AMC' : 'Dashboard'}
          </Link>
          <h1 className="text-xl font-semibold mt-1">{contract.title}</h1>
          <p className="text-[13px] text-[color:var(--text-muted)] mt-1 capitalize">
            {contract.kind ?? 'other'} · {contract.status}
            {contract.autoRenew ? ' · auto-renew' : ''}
          </p>
        </div>
        {canManage && (
          <button type="button" className="btn-primary px-4 py-2 rounded-lg text-sm" onClick={openEdit}>
            Edit
          </button>
        )}
      </div>

      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <DetailField label="Account">{accountLabel(contract.accountId)}</DetailField>
        <DetailField label="Value">{money(contract.value, contract.currency)}</DetailField>
        <DetailField label="Billing cycle">
          <span className="capitalize">{(contract.billingCycle ?? '—').replace(/_/g, ' ')}</span>
        </DetailField>
        <DetailField label="Start">{fmtDate(contract.startDate)}</DetailField>
        <DetailField label="End">{fmtDate(contract.endDate)}</DetailField>
        <DetailField label="Renewal">{fmtDate(contract.renewalDate)}</DetailField>
        <DetailField label="Linked SLA">{slaName(contract)}</DetailField>
        {contract.paymentTermsDays != null && <DetailField label="Payment terms">{contract.paymentTermsDays} days</DetailField>}
        {contract.governingLaw && <DetailField label="Governing law">{contract.governingLaw}</DetailField>}
        {contract.liabilityCap && <DetailField label="Liability cap">{contract.liabilityCap}</DetailField>}
        {(contract.kind === 'retainer' || contract.kind === 'amc') && (
          <DetailField label="Hours">
            {contract.hoursIncluded != null ? `${contract.hoursUsed ?? 0} / ${contract.hoursIncluded}h used` : '—'}
            {contract.hoursPeriod && (
              <span className="block text-[11px] text-[color:var(--text-muted)]">
                {fmtDate(contract.hoursPeriod.start)} to {contract.hoursPeriod.end ? fmtDate(contract.hoursPeriod.end) : 'open'}
                {contract.billableOnly ? ' · billable time only' : ''}
              </span>
            )}
          </DetailField>
        )}
        {contract.notes && (
          <div className="sm:col-span-2 lg:col-span-3">
            <DetailField label="Notes">
              <p className="whitespace-pre-wrap text-[color:var(--text-muted)]">{contract.notes}</p>
            </DetailField>
          </div>
        )}
      </div>

      {(contract.renewalHistory?.length ?? 0) > 0 && (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
          <div>
            <h2 className="text-sm font-semibold">Renewal history</h2>
            <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
              Each term: renewals through the renewal deal, automatic renewals, and expiry once the end date passed.
            </p>
          </div>
          <ul className="space-y-1.5 text-sm" aria-label="Renewal history">
            {[...contract.renewalHistory!].reverse().map((h, i) => (
              <li key={`${h.at}-${i}`} className="flex flex-wrap justify-between gap-2">
                <span>{renewalHistoryText(h, contract.currency)}</span>
                <span className="text-[color:var(--text-muted)] tabular-nums">{fmtDate(h.at)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {token && (
        <ContractRenewalPanel contract={contract} token={token} canManage={canManage} onChange={setContract} />
      )}

      {token && !contract.limited && <ContractApprovalGate contract={contract} token={token} canManage={canManage} onChange={setContract} />}
      {/* Activation, sending for signature and raises or extensions wait for the approval chain (AUT-142). */}
      {token && !contract.limited && (
        <ApprovalStatusPanel
          recordType="contract"
          recordId={contract._id}
          refreshKey={`${contract.status}|${contract.value}|${contract.endDate ?? ''}|${contract.signing?.status ?? ''}|${(contract.amendments ?? []).length}|${contract.approvalGate?.state ?? ''}`}
          actionLabel="activate it, send it for signature or apply the new terms"
        />
      )}
      {token && !contract.limited && (
        <ContractReviewPanel contract={contract} token={token} canManage={canManage} onChange={setContract} />
      )}
      {token && !contract.limited && (
        <ContractSigningPanel contract={contract} token={token} userId={user?.id} canManage={canManage} onChange={setContract} />
      )}
      {token && !contract.limited && (
        <ContractStructurePanel contract={contract} token={token} canManage={canManage} onChange={setContract} />
      )}
      {token && !contract.limited && (
        <ContractAmendmentsPanel contract={contract} token={token} userId={user?.id} canManage={canManage} onChange={setContract} />
      )}
      {token && !contract.limited && (
        <ContractBillingPanel contract={contract} token={token} canManage={canManage} />
      )}
      {token && !contract.limited && (
        <ContractObligationsPanel contract={contract} token={token} canManage={canManage} />
      )}

      {id && <RecordLinksPanel type="contract" id={id} />}

      {isHourly && (
        <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold">Support coverage</h2>
            <p className="text-[13px] text-[color:var(--text-muted)] mt-0.5">
              Hourly rate and support window for this agreement.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <DetailField label="Hourly rate">
              {contract.hourlyRate != null ? `${moneyRate(contract.hourlyRate, contract.currency)}/h` : '—'}
            </DetailField>
            <DetailField label="Support period">{supportPeriodLabel(contract.supportPeriod)}</DetailField>
            {(contract.supportPeriod === 'from_prod_release' || contract.supportPeriod === 'from_last_invoice') && (
              <DetailField label="Duration">
                {contract.supportDurationMonths != null ? `${contract.supportDurationMonths} months` : '—'}
              </DetailField>
            )}
            {contract.supportPeriod === 'from_prod_release' && (
              <DetailField label="Prod release date">{fmtDate(contract.prodReleaseDate)}</DetailField>
            )}
            {contract.supportPeriod === 'from_last_invoice' && (
              <DetailField label="Last invoice date">{fmtDate(contract.lastInvoiceDate)}</DetailField>
            )}
            <DetailField label="Support ends">
              {contract.supportEndsAt ? (
                <span className="font-medium">{fmtDate(contract.supportEndsAt)}</span>
              ) : (
                <span className="text-[color:var(--text-muted)]">{contract.supportNote || '—'}</span>
              )}
            </DetailField>
          </div>

          {contract.supportPeriod === 'from_last_invoice' && (
            <div className="pt-2 border-t border-[color:var(--border-subtle)]">
              <p className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)] mb-2">
                Recent invoices linked to this agreement
              </p>
              {(contract.recentInvoices?.length ?? 0) === 0 ? (
                <p className="text-sm text-[color:var(--text-muted)]">
                  No invoices yet. Support starts after the first invoice (including enhancements) is linked.
                </p>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {contract.recentInvoices!.map((inv) => (
                    <li key={inv._id} className="flex flex-wrap justify-between gap-2">
                      <span>
                        <Link to="/billing/invoices" className="text-[color:var(--accent)] hover:underline">
                          {inv.number}
                        </Link>
                        <span className="text-[color:var(--text-muted)] capitalize"> · {inv.status}</span>
                      </span>
                      <span className="text-[color:var(--text-muted)] tabular-nums">
                        {fmtDate(inv.issueDate)} · {money(inv.total, inv.currency)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      <ContractModal
        open={modal}
        title="Edit agreement"
        form={form}
        setForm={setForm}
        accounts={accounts}
        slaPolicies={slaPolicies}
        people={people}
        showHours={form.kind === 'retainer' || form.kind === 'amc'}
        showHourly={form.kind === 'hourly'}
        onClose={() => setModal(false)}
        onSubmit={save}
      />
    </div>
  );
}
