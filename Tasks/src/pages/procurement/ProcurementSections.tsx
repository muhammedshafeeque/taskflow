import { useCallback, useEffect, useState } from 'react';
import { withTaxIdSaveAnyway } from '../../lib/saveAnyway';
import AddressParts from '../../components/AddressParts';
import { addressPartsBody, addressPartsOf, emptyAddressParts, type AddressPartsValue } from '../../components/addressPartsValue';
import { UnitSelect } from '../../components/billing/UnitSelect';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { procurementApi, projectsApi } from '../../lib/api';
import type { PurchaseOrder, ProcurementSettings, ProcurementApprover, Vendor360, VendorListRow } from '../../lib/api';
import { ExportButton, Field, GhostButton, Modal, PrimaryButton, Select, SectionPage, StatusPill, TextArea, TextInput } from '../../components/moduleKit';
import { money, nameOf } from '../../components/moduleFormat';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { PersonMultiSelect, PersonSelect, toPeople } from '../../components/people';
import RecordLinksDrawer from '../../components/RecordLinksDrawer';
import { useRecordLinksParam } from '../../hooks/useRecordLinksParam';
import { allPoCategories, assetCategories, choiceLabel, poCategories, poCreates } from '../../lib/modulePickLists';
import { IndustryInput } from '../../components/industries';

const poStatusTone: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate' | 'violet'> = {
  draft: 'slate', pending_approval: 'amber', approved: 'blue', ordered: 'violet', partially_received: 'violet', received: 'green', cancelled: 'red',
};

/** What receiving a line makes when it doesn't say (AUT-199). */
/** What a line makes when it doesn't say: what the order's category creates (AUT-246). */
const defaultProvision = (category: string) => { const c = poCreates(category); return c === 'asset' || c === 'license' ? c : 'none'; };
/** A category that never creates anything, like services. */
const neverCreates = (category: string) => poCreates(category) === 'never';
const provisionLabel: Record<string, string> = { asset: 'Assets', license: 'Licence seats', none: 'Nothing (service)' };
/** Accepted so far; POs received before receipts existed count as fully received. */
const receivedOf = (p: PurchaseOrder, i: number) => p.lines[i].receivedQty ?? (p.status === 'received' ? p.lines[i].quantity : 0);

function idOf(ref: string | { _id?: string } | undefined): string {
  if (!ref) return '';
  return typeof ref === 'string' ? ref : (ref._id ?? '');
}

/** Only a draft that was never sent for approval can be deleted; everything else is cancelled with a reason (AUT-197). */
function canDeletePo(p: PurchaseOrder): boolean {
  return p.status === 'draft' && !p.submittedAt && !p.firstApprovedAt && !p.approvedAt;
}

function tableWrap(children: React.ReactNode) {
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
      <table className="w-full text-sm">{children}</table>
    </div>
  );
}

type Line = { description: string; quantity: number; unit?: string; unitPrice: number; provision?: string; assetCategory?: string };
type ReceiptForm = { po: PurchaseOrder; date: string; deliveryNote: string; lines: Array<{ receivedQty: string; rejectedQty: string; rejectReason: string }> };

const EMPTY_SETTINGS: ProcurementSettings = {
  singleApproverLimit: null,
  maxOrderAmount: null,
  secondApproverIds: [],
  approverLimits: [],
};

function PoList({ title, subtitle, fixedCategory }: { title: string; subtitle: string; fixedCategory?: string }) {
  const [linksId, setLinksId] = useRecordLinksParam('po');
  const { token, user } = useAuth();
  const [rows, setRows] = useState<PurchaseOrder[]>([]);
  const [vendors, setVendors] = useState<VendorListRow[]>([]);
  const [settings, setSettings] = useState<ProcurementSettings>(EMPTY_SETTINGS);
  const [approvers, setApprovers] = useState<ProcurementApprover[]>([]);
  const [editing, setEditing] = useState<{ _id?: string; title: string; vendorAccountId: string; category: string; currency: string; taxRate: string; expectedDate: string; lines: Line[]; notes: string; projectId: string; department: string } | null>(null);
  const [projects, setProjects] = useState<Array<{ _id: string; name: string; key?: string }>>([]);
  const [sending, setSending] = useState<{ po: PurchaseOrder; to: string; message: string } | null>(null);
  const [receiving, setReceiving] = useState<ReceiptForm | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsForm, setSettingsForm] = useState<{
    singleApproverLimit: string;
    maxOrderAmount: string;
    secondApproverIds: string[];
    approverLimits: Array<{ userId: string; maxAmount: string }>;
    poNumberPrefix: string;
    poNumberPadding: string;
    billMatchBasis: 'ordered' | 'received';
    billTolerancePercent: string;
    billOverAction: 'block' | 'approval';
    requireVendorApproval: boolean;
    requiredVendorDocuments: string[];
    budgetAction: 'warn' | 'block';
    departmentBudgets: Array<{ department: string; year: string; amount: string; currency: string }>;
    poTerms: string;
  }>({ singleApproverLimit: '', maxOrderAmount: '', secondApproverIds: [], approverLimits: [], poNumberPrefix: 'PO-', poNumberPadding: '4', billMatchBasis: 'ordered', billTolerancePercent: '0', billOverAction: 'block', requireVendorApproval: false, requiredVendorDocuments: [], budgetAction: 'warn', departmentBudgets: [], poTerms: '' });
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const canCreate = canAny(user, 'taskflow.procurement.po.create', 'taskflow.procurement.po.manage');
  const canApprove = canAny(user, 'taskflow.procurement.po.approve', 'taskflow.procurement.po.manage');
  const canManage = canAny(user, 'taskflow.procurement.po.manage');
  const canSettings = canAny(user, 'taskflow.procurement.settings.manage', 'taskflow.procurement.po.manage');

  const load = useCallback(() => {
    if (!token) return;
    procurementApi.listPos(token, fixedCategory ? { category: fixedCategory } : undefined).then((r) => { setLoading(false); if (r.success && r.data) setRows(r.data); });
    procurementApi.listVendors(token).then((r) => r.success && r.data && setVendors(r.data));
    procurementApi.settings(token).then((r) => r.success && r.data && setSettings(r.data));
    if (canSettings) {
      procurementApi.listApprovers(token).then((r) => r.success && r.data && setApprovers(r.data));
    }
  }, [token, fixedCategory, canSettings]);
  useEffect(load, [load]);

  /** AUT-333: a draft or pending PO opens in the same form with what was saved. */
  const openEdit = (p: PurchaseOrder) => {
    setEditing({
      _id: p._id,
      title: p.title,
      vendorAccountId: idOf(p.vendorAccountId as never),
      category: p.category,
      currency: p.currency,
      taxRate: String(p.taxRate ?? 0),
      expectedDate: p.expectedDate ? p.expectedDate.slice(0, 10) : '',
      lines: p.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit: l.unit, unitPrice: l.unitPrice, provision: l.provision, assetCategory: l.assetCategory })),
      notes: p.notes ?? '',
      projectId: idOf(p.projectId as never),
      department: p.department ?? '',
      ...(p.status === 'pending_approval' && idOf(p.firstApprovedBy as never) ? { clearsFirstApproval: true } : {}),
    } as never);
    if (token && !projects.length) projectsApi.listAllSummary(token).then((r) => { if (r.success && r.data) setProjects(r.data.data as unknown as Array<{ _id: string; name: string; key?: string }>); });
  };

  const openNew = () => {
    setEditing({ title: '', vendorAccountId: '', category: fixedCategory ?? 'hardware', currency: settings.defaultCurrency ?? 'USD', taxRate: '0', expectedDate: '', lines: [{ description: '', quantity: 1, unitPrice: 0 }], notes: '', projectId: '', department: '' });
    if (token && !projects.length) projectsApi.listAllSummary(token).then((r) => { if (r.success && r.data) setProjects(r.data.data as unknown as Array<{ _id: string; name: string; key?: string }>); });
  };
  /** Email the PO to the vendor as a PDF, or record that it went another way (AUT-201). */
  const sendToVendor = async (manual: boolean) => {
    if (!token || !sending) return;
    setErrMsg('');
    const res = await procurementApi.sendPo(sending.po._id, manual ? { manual: true, to: sending.to.trim() || undefined } : { to: sending.to.trim() || undefined, message: sending.message.trim() || undefined }, token);
    if (!res.success) return alert(res.message);
    setMsg(manual ? `${sending.po.poNumber} recorded as sent.` : `${sending.po.poNumber} sent to the vendor.`);
    setTimeout(() => setMsg(''), 5000);
    setSending(null);
    load();
  };
  const retryProvisioning = async (p: PurchaseOrder) => {
    if (!token) return;
    const res = await procurementApi.retryProvisioning(p._id, token);
    if (!res.success) return setErrMsg(res.message || 'Could not make the assets');
    const made = res.data?.provisioned;
    setMsg(`Finished ${p.poNumber}: ${made?.assetsCreated ?? 0} assets and ${made?.licensesCreated ?? 0} licences added.`);
    setTimeout(() => setMsg(''), 5000);
    load();
  };
  // Deactivated vendors, and vendors waiting for approval, can't be picked for a new PO (AUT-200).
  const usableVendors = vendors.filter((v) => !v.vendor || (v.vendor.active && v.vendor.approvalStatus === 'approved'));

  const openReceive = (p: PurchaseOrder) =>
    setReceiving({
      po: p,
      date: new Date().toISOString().slice(0, 10),
      deliveryNote: '',
      lines: p.lines.map((l, i) => ({ receivedQty: String(Math.max(0, l.quantity - receivedOf(p, i))), rejectedQty: '0', rejectReason: '' })),
    });

  const saveReceipt = async () => {
    if (!token || !receiving) return;
    setErrMsg('');
    const lines = receiving.lines
      .map((l, i) => ({ lineIndex: i, receivedQty: Number(l.receivedQty) || 0, rejectedQty: Number(l.rejectedQty) || 0, rejectReason: l.rejectReason.trim() || undefined }))
      .filter((l) => l.receivedQty > 0 || l.rejectedQty > 0);
    const res = await procurementApi.receivePo(receiving.po._id, { date: receiving.date, deliveryNote: receiving.deliveryNote.trim() || undefined, lines }, token);
    if (!res.success) {
      setErrMsg(res.message || 'Could not record the delivery');
      return;
    }
    const made = res.data?.provisioned;
    const parts = made ? [made.assetsCreated ? `${made.assetsCreated} asset${made.assetsCreated > 1 ? 's' : ''}` : '', made.licensesCreated ? `${made.licensesCreated} licence${made.licensesCreated > 1 ? 's' : ''}` : ''].filter(Boolean) : [];
    setMsg(`Delivery recorded for ${receiving.po.poNumber}${res.data?.status === 'received' ? ', now fully received' : ''}.${parts.length ? ` Added ${parts.join(' and ')} to Assets.` : ''}`);
    // The delivery is saved even when making the assets stopped part-way (AUT-203): Retry assets finishes it.
    const failed = (res.data as { provisionError?: string } | undefined)?.provisionError;
    if (failed) setErrMsg(`Some assets for ${receiving.po.poNumber} weren't made (${failed}). Use Retry assets on the PO to finish.`);
    setTimeout(() => setMsg(''), 6000);
    setReceiving(null);
    load();
  };

  const openSettings = () => {
    setSettingsForm({
      singleApproverLimit: settings.singleApproverLimit != null ? String(settings.singleApproverLimit) : '',
      maxOrderAmount: settings.maxOrderAmount != null ? String(settings.maxOrderAmount) : '',
      secondApproverIds: [...settings.secondApproverIds],
      approverLimits: settings.approverLimits
        .filter((l) => l.userId)
        .map((l) => ({ userId: l.userId!, maxAmount: String(l.maxAmount) })),
      poNumberPrefix: settings.poNumberPrefix ?? 'PO-',
      poNumberPadding: String(settings.poNumberPadding ?? 4),
      billMatchBasis: settings.billMatchBasis ?? 'ordered',
      billTolerancePercent: String(settings.billTolerancePercent ?? 0),
      billOverAction: settings.billOverAction ?? 'block',
      requireVendorApproval: Boolean(settings.requireVendorApproval),
      requiredVendorDocuments: settings.requiredVendorDocuments ?? [],
      budgetAction: settings.budgetAction ?? 'warn',
      departmentBudgets: (settings.departmentBudgets ?? []).map((b) => ({ department: b.department, year: String(b.year), amount: String(b.amount), currency: b.currency })),
      poTerms: settings.poTerms ?? '',
    });
    setSettingsOpen(true);
  };

  const saveSettings = async () => {
    if (!token) return;
    setErrMsg('');
    const payload = {
      singleApproverLimit: settingsForm.singleApproverLimit.trim() === '' ? null : Number(settingsForm.singleApproverLimit),
      maxOrderAmount: settingsForm.maxOrderAmount.trim() === '' ? null : Number(settingsForm.maxOrderAmount),
      secondApproverIds: settingsForm.secondApproverIds,
      approverLimits: settingsForm.approverLimits
        .filter((l) => l.userId && l.maxAmount.trim() !== '')
        .map((l) => ({ userId: l.userId, maxAmount: Number(l.maxAmount) })),
      poNumberPrefix: settingsForm.poNumberPrefix.trim(),
      poNumberPadding: Number(settingsForm.poNumberPadding),
      billMatchBasis: settingsForm.billMatchBasis,
      billTolerancePercent: Number(settingsForm.billTolerancePercent) || 0,
      billOverAction: settingsForm.billOverAction,
      requireVendorApproval: settingsForm.requireVendorApproval,
      requiredVendorDocuments: settingsForm.requiredVendorDocuments,
      budgetAction: settingsForm.budgetAction,
      departmentBudgets: settingsForm.departmentBudgets
        .filter((b) => b.department.trim())
        .map((b) => ({ department: b.department.trim(), year: Number(b.year), amount: Number(b.amount), currency: b.currency.trim().toUpperCase() })),
      poTerms: settingsForm.poTerms,
    };
    const res = await procurementApi.updateSettings(payload, token);
    if (!res.success) {
      setErrMsg(res.message || 'Failed to save procurement settings');
      return;
    }
    if (res.data) setSettings(res.data);
    setSettingsOpen(false);
    setMsg('Procurement settings saved.');
    setTimeout(() => setMsg(''), 4000);
  };

  const save = async () => {
    if (!token || !editing) return;
    if (!editing.vendorAccountId) return alert('Choose a vendor');
    // The id and the form's own note stay out of what is sent (AUT-333).
    const { _id: _ignored, clearsFirstApproval: _note, ...fields } = editing as typeof editing & { clearsFirstApproval?: boolean };
    void _ignored;
    void _note;
    const payload = {
      ...fields,
      taxRate: Number(editing.taxRate) || 0,
      expectedDate: editing.expectedDate || undefined,
      projectId: editing.projectId || undefined,
      department: editing.department.trim() || undefined,
      lines: editing.lines.filter((l) => l.description).map((l) => ({ ...l, unit: l.unit || undefined, provision: l.provision || undefined, assetCategory: l.assetCategory || undefined })),
    };
    const res = editing._id ? await procurementApi.updatePo(editing._id, payload, token) : await procurementApi.createPo(payload, token);
    if (res.success) { setEditing(null); load(); } else alert(res.message);
  };

  /** AUT-331: close short, send rejected items back, and raise a vendor credit for a return. */
  const afterRejects = async (p: PurchaseOrder, kind: string) => {
    if (!token) return;
    setErrMsg('');
    let res: { success: boolean; message?: string };
    if (kind === 'close_short') {
      const reason = window.prompt(`Close ${p.poNumber} for what was accepted? The rest is cancelled. Why?`);
      if (!reason?.trim()) return;
      res = await procurementApi.closePoShort(p._id, reason.trim(), token);
    } else if (kind === 'return') {
      const lines = p.lines.map((l, i) => ({ lineIndex: i, qty: (l.rejectedQty ?? 0) - (l.returnedQty ?? 0) })).filter((l) => l.qty > 0);
      const reason = window.prompt(`Send ${lines.reduce((t, l) => t + l.qty, 0)} rejected items on ${p.poNumber} back to the vendor. Reason?`);
      if (!reason?.trim()) return;
      res = await procurementApi.returnToVendor(p._id, { lines, reason: reason.trim() }, token);
    } else {
      const ret = (p.returns ?? []).find((r) => !r.vendorCreditId);
      if (!ret || !window.confirm(`Raise a vendor credit of ${ret.amount} ${p.currency} for ${ret.number} and apply it to this PO's open bills?`)) return;
      res = await procurementApi.creditForReturn(p._id, ret._id, token);
    }
    if (!res.success) return setErrMsg(res.message || 'That did not work');
    load();
  };

  const transition = async (p: PurchaseOrder, status: string) => {
    if (!token) return;
    setErrMsg('');
    let reason: string | undefined;
    if (status === 'cancelled') {
      // Approved and ordered POs need a reason; for drafts and rejections it is optional (AUT-197).
      const needsReason = p.status === 'approved' || p.status === 'ordered' || p.status === 'partially_received';
      const answer = window.prompt(
        needsReason ? `Why is ${p.poNumber} being cancelled?` : `Reason for ${p.status === 'pending_approval' ? 'rejecting' : 'cancelling'} ${p.poNumber} (optional)`
      );
      if (answer === null) return;
      reason = answer.trim();
      if (needsReason && !reason) {
        setErrMsg('Give a reason to cancel an approved or ordered purchase order.');
        return;
      }
    }
    const res = await procurementApi.transitionPo(p._id, status, token, reason);
    if (!res.success) {
      setErrMsg(res.message || 'Status update failed');
      return;
    }
    const data = res.data as (PurchaseOrder & { awaitingSecondApproval?: boolean; provisioned?: { assetsCreated: number; licensesCreated: number } }) | undefined;
    if (data?.awaitingSecondApproval) {
      setMsg('First approval recorded. A second approver is required to complete approval.');
      setTimeout(() => setMsg(''), 6000);
    } else if (data?.provisioned && (data.provisioned.assetsCreated || data.provisioned.licensesCreated)) {
      const parts = [
        data.provisioned.assetsCreated ? `${data.provisioned.assetsCreated} asset${data.provisioned.assetsCreated > 1 ? 's' : ''}` : '',
        data.provisioned.licensesCreated ? `${data.provisioned.licensesCreated} license${data.provisioned.licensesCreated > 1 ? 's' : ''}` : '',
      ].filter(Boolean).join(' and ');
      setMsg(`Received — provisioned ${parts} into Assets.`);
      setTimeout(() => setMsg(''), 6000);
    }
    load();
  };

  const remove = async (id: string) => {
    if (!token || !confirm('Delete this draft PO? This can’t be undone.')) return;
    setErrMsg('');
    const res = await procurementApi.removePo(id, token);
    if (!res.success) setErrMsg(res.message || 'Failed to delete PO');
    load();
  };

  const lineTotal = editing ? editing.lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0) : 0;

  const actionsFor = (p: PurchaseOrder) => {
    const actions: Array<{ label: string; status: string; disabled?: boolean; title?: string }> = [];
    const uid = user?.id ?? '';
    const isCreator = Boolean(uid && idOf(p.requestedBy) === uid);
    const isFirstApprover = Boolean(uid && idOf(p.firstApprovedBy) === uid);
    const hasFirstApproval = Boolean(idOf(p.firstApprovedBy));

    if (p.status === 'draft' && canCreate) {
      actions.push({ label: 'Submit', status: 'pending_approval' });
      // A draft that was sent back from approval can't be deleted, so it can be cancelled instead.
      if (!canDeletePo(p)) actions.push({ label: 'Cancel PO', status: 'cancelled' });
    } else if (p.status === 'pending_approval' && canApprove) {
      const approveDisabled = isCreator || isFirstApprover;
      const approveTitle = isCreator
        ? 'The creator of a purchase order cannot approve it'
        : isFirstApprover
          ? 'A different user must provide the second approval'
          : undefined;
      actions.push({
        label: hasFirstApproval ? '2nd Approve' : 'Approve',
        status: 'approved',
        disabled: approveDisabled,
        title: approveTitle,
      });
      actions.push({ label: 'Reject', status: 'cancelled' });
    } else if (p.status === 'approved' && canManage) {
      actions.push({ label: 'Send to vendor', status: 'send' });
      actions.push({ label: 'Mark ordered', status: 'ordered' });
      actions.push({ label: 'Cancel PO', status: 'cancelled' });
    } else if ((p.status === 'ordered' || p.status === 'partially_received') && canManage) {
      // Receiving line by line goes through the receive form (AUT-199); "Receive all" takes in what is outstanding.
      actions.push({ label: 'Receive…', status: 'receive' });
      actions.push({ label: 'Receive all', status: 'received' });
      if (p.status === 'partially_received') actions.push({ label: 'Close short…', status: 'close_short' });
      actions.push({ label: 'Cancel PO', status: 'cancelled' });
    }
    if (canManage && p.lines.some((l) => (l.rejectedQty ?? 0) > (l.returnedQty ?? 0))) actions.push({ label: 'Return rejected…', status: 'return' });
    if (canManage && (p.returns ?? []).some((r) => !r.vendorCreditId && r.amount > 0)) actions.push({ label: 'Credit the return', status: 'credit' });
    return actions;
  };

  return (
    <SectionPage
      title={title}
      subtitle={subtitle}
      toolbar={
        <div className="flex gap-2">
          {canSettings && <GhostButton onClick={openSettings}>Settings</GhostButton>}
          <ExportButton rows={rows} filename="purchase-orders" columns={[
            { header: 'PO', value: (r) => r.poNumber },
            { header: 'Title', value: (r) => r.title },
            { header: 'Vendor', value: (r) => nameOf(r.vendorAccountId, '') },
            { header: 'Category', value: (r) => choiceLabel(allPoCategories(), r.category) },
            { header: 'Status', value: (r) => r.status },
            { header: 'Currency', value: (r) => r.currency },
            { header: 'Total', value: (r) => r.total },
          ]} />
          {canCreate && <PrimaryButton onClick={openNew}>+ New PO</PrimaryButton>}
        </div>
      }
    >
      {(settings.singleApproverLimit != null || settings.maxOrderAmount != null) && (
        <div className="mb-3 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-4 py-2 text-xs text-[color:var(--text-muted)] flex flex-wrap gap-4">
          {settings.singleApproverLimit != null && (
            <span>2nd approver required above: <strong className="text-[color:var(--text-primary)]">{money(settings.singleApproverLimit)}</strong></span>
          )}
          {settings.maxOrderAmount != null && (
            <span>Max PO total: <strong className="text-[color:var(--text-primary)]">{money(settings.maxOrderAmount)}</strong></span>
          )}
        </div>
      )}
      {msg && <div className="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-600 dark:text-emerald-400">{msg}</div>}
      {errMsg && <div className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-sm text-rose-500">{errMsg}</div>}
      {loading ? <ModuleLoader size="block" label="Loading purchase orders…" /> : rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No purchase orders yet.</p>
      ) : (
        tableWrap(
          <>
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr><th className="text-left px-4 py-2.5 font-medium">PO</th><th className="text-left px-4 py-2.5 font-medium">Vendor</th><th className="text-left px-4 py-2.5 font-medium">Status</th><th className="text-right px-4 py-2.5 font-medium">Total</th><th className="px-4 py-2.5" /></tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p._id} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)]">
                  <td className="px-4 py-2.5">
                    <p className="font-medium">{p.title}</p>
                    <p className="text-[11px] text-[color:var(--text-muted)]">
                      {p.poNumber} · {choiceLabel(allPoCategories(), p.category)}
                      {p.requestedBy && typeof p.requestedBy === 'object' && p.requestedBy.name ? ` · by ${p.requestedBy.name}` : ''}
                    </p>
                  </td>
                  <td className="px-4 py-2.5">
                    {p.vendorAccountId && typeof p.vendorAccountId === 'object' && p.vendorAccountId._id ? (
                      <Link to={`/crm/accounts/${p.vendorAccountId._id}`} className="text-[color:var(--accent)] hover:underline">
                        {nameOf(p.vendorAccountId, '—')}
                      </Link>
                    ) : (
                      nameOf(p.vendorAccountId, '—')
                    )}
                    {p.projectId && typeof p.projectId === 'object' && p.projectId._id && (
                      <p className="text-[11px]">
                        <Link to={`/projects/${p.projectId._id}/dashboard`} className="text-[color:var(--accent)] hover:underline">
                          {p.projectId.key ?? 'Project'}
                        </Link>
                      </p>
                    )}
                    {p.contractId && typeof p.contractId === 'object' && p.contractId._id && (
                      <p className="text-[11px]">
                        <Link to="/contracts" className="text-[color:var(--accent)] hover:underline">
                          {p.contractId.title ?? 'Contract'}
                        </Link>
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusPill label={p.status.replace('_', ' ')} tone={poStatusTone[p.status]} />
                    {(p.status === 'ordered' || p.status === 'partially_received') && p.lines.length > 0 && (
                      <p className="text-[11px] text-[color:var(--text-muted)] mt-1">
                        {p.lines.reduce((s, _l, i) => s + receivedOf(p, i), 0)} of {p.lines.reduce((s, l) => s + l.quantity, 0)} received
                        {p.lines.some((l) => (l.rejectedQty ?? 0) > 0) ? ` · ${p.lines.reduce((s, l) => s + (l.rejectedQty ?? 0), 0)} rejected` : ''}
                      </p>
                    )}
                    {p.status === 'pending_approval' && p.firstApprovedBy && typeof p.firstApprovedBy === 'object' && (
                      <p className="text-[11px] text-[color:var(--text-muted)] mt-1">
                        1st approved by {p.firstApprovedBy.name || p.firstApprovedBy.email || 'approver'}
                      </p>
                    )}
                    {p.sentToVendorAt && (
                      <p className="text-[11px] text-[color:var(--text-muted)] mt-1">Sent {new Date(p.sentToVendorAt).toLocaleDateString()}{p.sentToVendorEmail ? ` to ${p.sentToVendorEmail}` : ''}</p>
                    )}
                    {p.provisionError && <p className="text-[11px] text-amber-600 mt-1" title={p.provisionError}>Some assets still to make</p>}
                    {p.status === 'cancelled' && p.cancelReason && (
                      <p className="text-[11px] text-[color:var(--text-muted)] mt-1" title={p.cancelReason}>
                        Reason: {p.cancelReason.length > 60 ? `${p.cancelReason.slice(0, 60)}…` : p.cancelReason}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {money(p.total, p.currency)}
                    {p.billing && p.billing.bills > 0 && (
                      <p className="text-[11px] text-[color:var(--text-muted)]">
                        Billed {money(p.billing.billedTotal, p.currency)} · left {money(p.billing.remainingTotal, p.currency)}
                      </p>
                    )}
                    {(p.budget?.lines ?? []).map((b) => (
                      <p key={b.kind} className={`text-[11px] ${b.over ? 'text-rose-500' : 'text-[color:var(--text-muted)]'}`} title={b.notCompared ?? `${b.name}: ${money(b.budget, b.currency)} budget, ${money(b.committed, b.currency)} already on other POs`}>
                        {b.notCompared ? `${b.kind === 'project' ? 'Project' : 'Dept'} budget in ${b.currency}` : b.over ? `Over ${b.kind} budget by ${money(-b.remainingAfter, b.currency)}` : `${b.kind === 'project' ? 'Project' : 'Dept'} budget left after: ${money(b.remainingAfter, b.currency)}`}
                      </p>
                    ))}
                    {!p.budget && p.budgetWarning && <p className="text-[11px] text-rose-500" title={p.budgetWarning}>Over budget</p>}
                  </td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    {actionsFor(p).map((t) => (
                      <button
                        key={t.status}
                        disabled={t.disabled}
                        title={t.title}
                        onClick={() => (t.status === 'receive' ? openReceive(p) : t.status === 'send' ? setSending({ po: p, to: '', message: '' }) : ['close_short', 'return', 'credit'].includes(t.status) ? afterRejects(p, t.status) : transition(p, t.status))}
                        className={`text-xs mr-3 ${t.disabled ? 'text-[color:var(--text-muted)] opacity-50 cursor-not-allowed' : 'text-[color:var(--accent)] hover:underline'}`}
                      >
                        {t.label}
                      </button>
                    ))}
                    {p.provisionError && canManage && <button onClick={() => retryProvisioning(p)} className="text-amber-600 hover:underline text-xs mr-3" title={p.provisionError}>Retry assets</button>}
                    {['ordered', 'partially_received', 'received'].includes(p.status) && canManage && <button onClick={() => setSending({ po: p, to: p.sentToVendorEmail ?? '', message: '' })} className="text-[color:var(--accent)] hover:underline text-xs mr-3">{p.sentToVendorAt ? 'Resend' : 'Send'}</button>}
                    {p.status !== 'draft' && p.status !== 'cancelled' && <button onClick={() => token && procurementApi.openPoPdf(p._id, token)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">PDF</button>}
                    {canManage && (p.status === 'draft' || p.status === 'pending_approval') && <button onClick={() => openEdit(p)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Edit</button>}
                    {(p as { purchaseRequestId?: string }).purchaseRequestId && <button onClick={() => token && procurementApi.openPoQuoteFile(p._id, token)} className="text-[color:var(--accent)] hover:underline text-xs mr-3" title="The chosen vendor quote, when it has a file">Quote</button>}
                    <button onClick={() => setLinksId(p._id)} className="text-[color:var(--accent)] hover:underline text-xs mr-3">Links</button>
                    {canManage && canDeletePo(p) && <button onClick={() => remove(p._id)} className="text-rose-500 hover:underline text-xs">Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </>
        )
      )}

      {sending && (
        <Modal title={`Send ${sending.po.poNumber} to the vendor`} onClose={() => setSending(null)} footer={<><GhostButton onClick={() => setSending(null)}>Cancel</GhostButton><GhostButton onClick={() => sendToVendor(true)}>Record as sent</GhostButton><PrimaryButton onClick={() => sendToVendor(false)}>Email PDF</PrimaryButton></>}>
          <p className="text-sm text-[color:var(--text-muted)] mb-3">The PO goes as a PDF.{sending.po.status === 'approved' ? ' Sending it marks it ordered.' : ''} Use Record as sent if you sent it some other way.</p>
          <Field label="To (empty: the vendor's main contact)"><TextInput type="email" value={sending.to} onChange={(e) => setSending({ ...sending, to: e.target.value })} /></Field>
          <Field label="Message (optional)"><TextArea rows={3} value={sending.message} onChange={(e) => setSending({ ...sending, message: e.target.value })} /></Field>
          <button onClick={() => token && procurementApi.openPoPdf(sending.po._id, token)} className="text-xs text-[color:var(--accent)] hover:underline">Preview the PDF</button>
        </Modal>
      )}

      {editing && (
        <Modal title={editing._id ? 'Edit PO' : 'New purchase order'} onClose={() => setEditing(null)} wide footer={<><GhostButton onClick={() => setEditing(null)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <div className="grid grid-cols-2 gap-3">
            {(editing as { clearsFirstApproval?: boolean }).clearsFirstApproval && (
              <p className="sm:col-span-2 text-xs text-amber-600">This PO already has its first approval. Saving changes clears it, and it needs approving again.</p>
            )}
            <Field label="Title"><TextInput value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} /></Field>
            <Field label="Vendor">
              <Select value={editing.vendorAccountId} onChange={(e) => setEditing({ ...editing, vendorAccountId: e.target.value })}>
                <option value="">Select…</option>
                {usableVendors.map((v) => <option key={v._id} value={v._id}>{v.name}</option>)}
              </Select>
            </Field>
            <Field label="Category">
              <Select value={editing.category} onChange={(e) => setEditing({ ...editing, category: e.target.value })}>
                {poCategories(editing.category).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </Select>
            </Field>
            <Field label="Currency"><TextInput value={editing.currency} onChange={(e) => setEditing({ ...editing, currency: e.target.value })} /></Field>
            <Field label="Tax %"><TextInput type="number" min={0} value={editing.taxRate} onChange={(e) => setEditing({ ...editing, taxRate: e.target.value })} /></Field>
            <Field label="Expected delivery"><TextInput type="date" value={editing.expectedDate} onChange={(e) => setEditing({ ...editing, expectedDate: e.target.value })} /></Field>
            <Field label="Project (its budget is checked)">
              <Select value={editing.projectId} onChange={(e) => setEditing({ ...editing, projectId: e.target.value })}>
                <option value="">None</option>
                {projects.map((pr) => <option key={pr._id} value={pr._id}>{pr.key ? `${pr.key} · ` : ''}{pr.name}</option>)}
              </Select>
            </Field>
            <Field label="Department (its budget is checked)"><TextInput value={editing.department} onChange={(e) => setEditing({ ...editing, department: e.target.value })} /></Field>
          </div>
          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Line items</span>
              <button onClick={() => setEditing({ ...editing, lines: [...editing.lines, { description: '', quantity: 1, unitPrice: 0 }] })} className="text-xs text-[color:var(--accent)] hover:underline">+ Add line</button>
            </div>
            <div className="space-y-2">
              {editing.lines.map((l, i) => (
                <div key={i} className={`grid ${neverCreates(editing.category) ? 'grid-cols-[1fr_70px_100px_90px_auto]' : 'grid-cols-[1fr_70px_100px_90px_130px_110px_auto]'} gap-2 items-center`}>
                  <TextInput placeholder="Description" value={l.description} onChange={(e) => { const lines = [...editing.lines]; lines[i] = { ...l, description: e.target.value }; setEditing({ ...editing, lines }); }} />
                  <TextInput type="number" value={l.quantity} onChange={(e) => { const lines = [...editing.lines]; lines[i] = { ...l, quantity: Number(e.target.value) }; setEditing({ ...editing, lines }); }} />
                  <UnitSelect className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1.5 text-sm" ariaLabel={`Unit for line ${i + 1}`} value={l.unit || undefined} onChange={(v) => { const lines = [...editing.lines]; lines[i] = { ...l, unit: v }; setEditing({ ...editing, lines }); }} />
                  <TextInput type="number" value={l.unitPrice} onChange={(e) => { const lines = [...editing.lines]; lines[i] = { ...l, unitPrice: Number(e.target.value) }; setEditing({ ...editing, lines }); }} />
                  {!neverCreates(editing.category) && (
                    <>
                      <Select aria-label="On receipt makes" value={l.provision ?? ''} onChange={(e) => { const lines = [...editing.lines]; lines[i] = { ...l, provision: e.target.value }; setEditing({ ...editing, lines }); }}>
                        <option value="">{provisionLabel[defaultProvision(editing.category)]} (default)</option>
                        {Object.entries(provisionLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </Select>
                      <Select aria-label="Asset category" disabled={(l.provision || defaultProvision(editing.category)) !== 'asset'} value={l.assetCategory ?? ''} onChange={(e) => { const lines = [...editing.lines]; lines[i] = { ...l, assetCategory: e.target.value }; setEditing({ ...editing, lines }); }}>
                        <option value="">Guess type</option>
                        {assetCategories(l.assetCategory).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                      </Select>
                    </>
                  )}
                  <button onClick={() => setEditing({ ...editing, lines: editing.lines.filter((_, j) => j !== i) })} className="text-rose-500 text-sm px-2">✕</button>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-[color:var(--text-muted)] mt-1">
              {neverCreates(editing.category) ? 'Columns: description · qty · unit · unit price. Orders of this category never add assets or licences when received.' : 'Columns: description · qty · unit · unit price · what receiving the line adds to Assets · asset type.'}
            </p>
            <p className="text-right text-sm font-semibold mt-2">
              Subtotal: {money(lineTotal, editing.currency)}
              {Number(editing.taxRate) > 0 && <> · Total with tax: {money(Math.round(lineTotal * (1 + Number(editing.taxRate) / 100) * 100) / 100, editing.currency)}</>}
            </p>
          </div>
          <Field label="Notes"><TextArea rows={2} value={editing.notes} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} /></Field>
        </Modal>
      )}

      {receiving && (
        <Modal
          title={`Receive goods: ${receiving.po.poNumber}`}
          onClose={() => setReceiving(null)}
          wide
          footer={<><GhostButton onClick={() => setReceiving(null)}>Cancel</GhostButton><PrimaryButton onClick={saveReceipt}>Record delivery</PrimaryButton></>}
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label="Delivered on"><TextInput type="date" value={receiving.date} onChange={(e) => setReceiving({ ...receiving, date: e.target.value })} /></Field>
            <Field label="Delivery note number"><TextInput maxLength={60} value={receiving.deliveryNote} onChange={(e) => setReceiving({ ...receiving, deliveryNote: e.target.value })} /></Field>
          </div>
          <table className="w-full text-sm mt-2">
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr><th className="text-left py-1.5 font-medium">Line</th><th className="text-right py-1.5 font-medium">Ordered</th><th className="text-right py-1.5 font-medium">So far</th><th className="py-1.5 font-medium">Accepted now</th><th className="py-1.5 font-medium">Rejected</th><th className="text-left py-1.5 font-medium">Why rejected</th></tr>
            </thead>
            <tbody>
              {receiving.po.lines.map((l, i) => {
                const row = receiving.lines[i];
                const upd = (patch: Partial<typeof row>) => setReceiving({ ...receiving, lines: receiving.lines.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                return (
                  <tr key={i} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1.5 pr-2">{l.description}</td>
                    <td className="py-1.5 text-right tabular-nums">{l.quantity}</td>
                    <td className="py-1.5 text-right tabular-nums">{receivedOf(receiving.po, i)}{(l.rejectedQty ?? 0) > 0 ? ` (+${l.rejectedQty} rejected)` : ''}</td>
                    <td className="py-1.5 px-1"><TextInput type="number" min={0} value={row.receivedQty} onChange={(e) => upd({ receivedQty: e.target.value })} /></td>
                    <td className="py-1.5 px-1"><TextInput type="number" min={0} value={row.rejectedQty} onChange={(e) => upd({ rejectedQty: e.target.value })} /></td>
                    <td className="py-1.5 pl-1"><TextInput placeholder={Number(row.rejectedQty) > 0 ? 'Required' : ''} value={row.rejectReason} onChange={(e) => upd({ rejectReason: e.target.value })} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="text-xs text-[color:var(--text-muted)] mt-2">
            Accepted goods are added to Assets now, dated the delivery day. Rejected items don't count as received, so they stay outstanding for the vendor to replace.
          </p>
        </Modal>
      )}

      {settingsOpen && (
        <Modal
          title="Purchase order settings"
          onClose={() => setSettingsOpen(false)}
          wide
          footer={<><GhostButton onClick={() => setSettingsOpen(false)}>Cancel</GhostButton><PrimaryButton onClick={saveSettings}>Save settings</PrimaryButton></>}
        >
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">PO numbering</p>
          <div className="grid grid-cols-2 gap-3 mb-1">
            <Field label="Prefix">
              <TextInput
                maxLength={12}
                placeholder="PO-"
                value={settingsForm.poNumberPrefix}
                onChange={(e) => setSettingsForm({ ...settingsForm, poNumberPrefix: e.target.value })}
              />
            </Field>
            <Field label="Digits">
              <TextInput
                type="number"
                min={1}
                max={9}
                value={settingsForm.poNumberPadding}
                onChange={(e) => setSettingsForm({ ...settingsForm, poNumberPadding: e.target.value })}
              />
            </Field>
          </div>
          <p className="text-xs text-[color:var(--text-muted)] mb-3">
            Next POs look like {settingsForm.poNumberPrefix || 'PO-'}{'1'.padStart(Math.min(9, Math.max(1, Number(settingsForm.poNumberPadding) || 4)), '0')}. Numbers are never reused, and changing the format doesn’t renumber existing POs. New POs start in {settings.defaultCurrency ?? 'USD'}, the workspace base currency.
          </p>
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">Bills against POs</p>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Match bills to what was">
              <Select value={settingsForm.billMatchBasis} onChange={(e) => setSettingsForm({ ...settingsForm, billMatchBasis: e.target.value as 'ordered' | 'received' })}>
                <option value="ordered">Ordered</option>
                <option value="received">Received (three-way match)</option>
              </Select>
            </Field>
            <Field label="Tolerance %">
              <TextInput type="number" min={0} max={100} value={settingsForm.billTolerancePercent} onChange={(e) => setSettingsForm({ ...settingsForm, billTolerancePercent: e.target.value })} />
            </Field>
            <Field label="A bill over that is">
              <Select value={settingsForm.billOverAction} onChange={(e) => setSettingsForm({ ...settingsForm, billOverAction: e.target.value as 'block' | 'approval' })}>
                <option value="block">Refused</option>
                <option value="approval">Held for an approver to accept</option>
              </Select>
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm mt-2 mb-3">
            <input type="checkbox" checked={settingsForm.requireVendorApproval} onChange={(e) => setSettingsForm({ ...settingsForm, requireVendorApproval: e.target.checked })} />
            New vendors, and vendors given a new bank account, need approval before POs or bills go to them
          </label>
          <p className="text-xs mb-1">Documents a vendor must have on file, not expired, before a PO goes to them</p>
          <div className="flex flex-wrap gap-3 mb-3">
            {['registration', 'tax_certificate', 'nda', 'insurance', 'contract', 'bank_letter'].map((k) => (
              <label key={k} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={settingsForm.requiredVendorDocuments.includes(k)}
                  onChange={(e) =>
                    setSettingsForm({ ...settingsForm, requiredVendorDocuments: e.target.checked ? [...settingsForm.requiredVendorDocuments, k] : settingsForm.requiredVendorDocuments.filter((x) => x !== k) })
                  }
                />
                {k.replace('_', ' ')}
              </label>
            ))}
          </div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">Budgets</p>
          <Field label="A PO over its project or department budget">
            <Select value={settingsForm.budgetAction} onChange={(e) => setSettingsForm({ ...settingsForm, budgetAction: e.target.value as 'warn' | 'block' })}>
              <option value="warn">Gets a warning but can go ahead</option>
              <option value="block">Can't go for approval</option>
            </Select>
          </Field>
          <p className="text-[11px] text-[color:var(--text-muted)] mb-1">Project budgets are set on each project. Department budgets are for a calendar year:</p>
          {settingsForm.departmentBudgets.map((b, i) => (
            <div key={i} className="grid grid-cols-[1fr_80px_110px_70px_auto] gap-2 mb-2">
              <TextInput placeholder="Department" value={b.department} onChange={(e) => { const list = [...settingsForm.departmentBudgets]; list[i] = { ...b, department: e.target.value }; setSettingsForm({ ...settingsForm, departmentBudgets: list }); }} />
              <TextInput type="number" placeholder="Year" value={b.year} onChange={(e) => { const list = [...settingsForm.departmentBudgets]; list[i] = { ...b, year: e.target.value }; setSettingsForm({ ...settingsForm, departmentBudgets: list }); }} />
              <TextInput type="number" placeholder="Amount" value={b.amount} onChange={(e) => { const list = [...settingsForm.departmentBudgets]; list[i] = { ...b, amount: e.target.value }; setSettingsForm({ ...settingsForm, departmentBudgets: list }); }} />
              <TextInput placeholder="USD" maxLength={3} value={b.currency} onChange={(e) => { const list = [...settingsForm.departmentBudgets]; list[i] = { ...b, currency: e.target.value.toUpperCase() }; setSettingsForm({ ...settingsForm, departmentBudgets: list }); }} />
              <button onClick={() => setSettingsForm({ ...settingsForm, departmentBudgets: settingsForm.departmentBudgets.filter((_, j) => j !== i) })} className="text-rose-500 text-sm px-2">✕</button>
            </div>
          ))}
          <button onClick={() => setSettingsForm({ ...settingsForm, departmentBudgets: [...settingsForm.departmentBudgets, { department: '', year: String(new Date().getFullYear()), amount: '', currency: settings.defaultCurrency ?? 'USD' }] })} className="text-xs text-[color:var(--accent)] hover:underline mb-3">+ Add department budget</button>
          <Field label="Terms printed on POs sent to vendors"><TextArea rows={3} value={settingsForm.poTerms} onChange={(e) => setSettingsForm({ ...settingsForm, poTerms: e.target.value })} /></Field>
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">Approval limits</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Two-step approval threshold (leave empty for 1 approver)">
              <TextInput
                type="number"
                min={0}
                placeholder="e.g. 1000"
                value={settingsForm.singleApproverLimit}
                onChange={(e) => setSettingsForm({ ...settingsForm, singleApproverLimit: e.target.value })}
              />
            </Field>
            <Field label="Maximum PO amount (leave empty for unlimited)">
              <TextInput
                type="number"
                min={0}
                placeholder="e.g. 50000"
                value={settingsForm.maxOrderAmount}
                onChange={(e) => setSettingsForm({ ...settingsForm, maxOrderAmount: e.target.value })}
              />
            </Field>
          </div>

          <div className="mt-3">
            <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">
              Designated 2nd approvers (optional — if none selected, any other approver can give 2nd approval)
            </p>
            <PersonMultiSelect
              values={settingsForm.secondApproverIds}
              onChange={(v) => setSettingsForm({ ...settingsForm, secondApproverIds: v })}
              people={toPeople(approvers)}
              placeholder={approvers.length === 0 ? 'No workspace members found' : 'Search people…'}
              disabled={approvers.length === 0}
              aria-label="Designated second approvers"
            />
          </div>

          <div className="mt-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Per-approver amount limits</span>
              <button
                type="button"
                onClick={() => setSettingsForm({ ...settingsForm, approverLimits: [...settingsForm.approverLimits, { userId: '', maxAmount: '' }] })}
                className="text-xs text-[color:var(--accent)] hover:underline"
              >
                + Add limit
              </button>
            </div>
            <div className="space-y-2">
              {settingsForm.approverLimits.map((rule, idx) => (
                <div key={idx} className="grid grid-cols-[1fr_140px_auto] gap-2 items-center">
                  <PersonSelect
                    value={rule.userId}
                    onChange={(v) => {
                      const next = [...settingsForm.approverLimits];
                      next[idx] = { ...rule, userId: v };
                      setSettingsForm({ ...settingsForm, approverLimits: next });
                    }}
                    people={toPeople(approvers)}
                    placeholder="Search approver…"
                    aria-label="Approver"
                  />
                  <TextInput
                    type="number"
                    min={0}
                    placeholder="Max amount"
                    value={rule.maxAmount}
                    onChange={(e) => {
                      const next = [...settingsForm.approverLimits];
                      next[idx] = { ...rule, maxAmount: e.target.value };
                      setSettingsForm({ ...settingsForm, approverLimits: next });
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setSettingsForm({ ...settingsForm, approverLimits: settingsForm.approverLimits.filter((_, j) => j !== idx) })}
                    className="text-rose-500 text-sm px-2"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>
        </Modal>
      )}

      {linksId && (
        <RecordLinksDrawer type="purchase_order" id={linksId} title={rows.find((r) => r._id === linksId)?.title} onClose={() => setLinksId(null)} />
      )}
    </SectionPage>
  );
}

export function ProcurementPos() {
  return <PoList title="Purchase orders" subtitle="Draft, approve, order, and receive POs with a full approval flow." />;
}
export function ProcurementLicenses() {
  return <PoList title="License purchases" subtitle="Software and subscription purchases feeding the Assets license register." fixedCategory="software" />;
}

const vendorTone: Record<string, 'green' | 'amber' | 'red' | 'slate'> = { approved: 'green', pending_approval: 'amber', rejected: 'red' };
const TAX_KINDS = ['gstin', 'vat', 'pan', 'ein', 'tin', 'other'];
const DOC_KINDS = ['registration', 'tax_certificate', 'nda', 'insurance', 'contract', 'bank_letter', 'other'];
const ROUTING_TYPES = ['ifsc', 'sort_code', 'aba', 'bsb', 'swift', 'other'];
const pct = (n: number | null) => (n == null ? '—' : `${n}%`);
const day = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString() : '—');

type VendorForm = {
  name: string;
  industry: string;
  website: string;
  billingAddress: string;
  /** Postal code, city, state and country (AUT-363). */
  parts: AddressPartsValue;
  notes: string;
  paymentTermsDays: string;
  taxRegistrations: Array<{ kind: string; number: string; country?: string }>;
  contacts: Array<{ name: string; email?: string; phone?: string; role?: string; primary?: boolean }>;
};
const emptyVendor: VendorForm = { name: '', industry: '', website: '', billingAddress: '', parts: emptyAddressParts, notes: '', paymentTermsDays: '', taxRegistrations: [], contacts: [] };

/** Tax registrations and contacts, edited as small lists (AUT-200). */
function VendorDetailsFields({ form, setForm }: { form: VendorForm; setForm: (f: VendorForm) => void }) {
  const { token } = useAuth();
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><TextInput value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="Industry"><IndustryInput id="vendor-industry" value={form.industry} onChange={(v) => setForm({ ...form, industry: v })} className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm outline-none focus:border-[color:var(--accent)] transition" /></Field>
        <Field label="Website"><TextInput value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} /></Field>
        <Field label="Payment terms (days, blank = 30)"><TextInput type="number" min={0} max={365} value={form.paymentTermsDays} onChange={(e) => setForm({ ...form, paymentTermsDays: e.target.value })} /></Field>
      </div>
      <Field label="Address"><TextArea rows={2} value={form.billingAddress} onChange={(e) => setForm({ ...form, billingAddress: e.target.value })} /></Field>
      <AddressParts token={token} value={form.parts} onChange={(parts) => setForm({ ...form, parts })} inputClass="w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm outline-none focus:border-[color:var(--accent)] transition" />
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Tax registrations</span>
          <button type="button" onClick={() => setForm({ ...form, taxRegistrations: [...form.taxRegistrations, { kind: 'gstin', number: '' }] })} className="text-xs text-[color:var(--accent)] hover:underline">+ Add</button>
        </div>
        {form.taxRegistrations.map((t, i) => (
          <div key={i} className="grid grid-cols-[110px_1fr_120px_auto] gap-2 mb-2">
            <Select value={t.kind} onChange={(e) => setForm({ ...form, taxRegistrations: form.taxRegistrations.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)) })}>
              {TAX_KINDS.map((k) => <option key={k} value={k}>{k.toUpperCase()}</option>)}
            </Select>
            <TextInput placeholder="Number" value={t.number} onChange={(e) => setForm({ ...form, taxRegistrations: form.taxRegistrations.map((x, j) => (j === i ? { ...x, number: e.target.value } : x)) })} />
            <TextInput placeholder="Country" value={t.country ?? ''} onChange={(e) => setForm({ ...form, taxRegistrations: form.taxRegistrations.map((x, j) => (j === i ? { ...x, country: e.target.value } : x)) })} />
            <button type="button" onClick={() => setForm({ ...form, taxRegistrations: form.taxRegistrations.filter((_, j) => j !== i) })} className="text-rose-500 text-sm px-2">✕</button>
          </div>
        ))}
      </div>
      <div>
        <div className="flex items-center justify-between mb-1">
          <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Contacts</span>
          <button type="button" onClick={() => setForm({ ...form, contacts: [...form.contacts, { name: '', email: '', phone: '', role: '', primary: form.contacts.length === 0 }] })} className="text-xs text-[color:var(--accent)] hover:underline">+ Add</button>
        </div>
        {form.contacts.map((c, i) => {
          const upd = (patch: Partial<typeof c>) => setForm({ ...form, contacts: form.contacts.map((x, j) => (j === i ? { ...x, ...patch } : patch.primary ? { ...x, primary: false } : x)) });
          return (
            <div key={i} className="grid grid-cols-[1fr_1fr_120px_100px_auto_auto] gap-2 mb-2 items-center">
              <TextInput placeholder="Name" value={c.name} onChange={(e) => upd({ name: e.target.value })} />
              <TextInput placeholder="Email" value={c.email ?? ''} onChange={(e) => upd({ email: e.target.value })} />
              <TextInput placeholder="Phone" value={c.phone ?? ''} onChange={(e) => upd({ phone: e.target.value })} />
              <TextInput placeholder="Role" value={c.role ?? ''} onChange={(e) => upd({ role: e.target.value })} />
              <label className="text-xs flex items-center gap-1"><input type="radio" checked={Boolean(c.primary)} onChange={() => upd({ primary: true })} />Main</label>
              <button type="button" onClick={() => setForm({ ...form, contacts: form.contacts.filter((_, j) => j !== i) })} className="text-rose-500 text-sm px-2">✕</button>
            </div>
          );
        })}
      </div>
      <Field label="Notes"><TextArea rows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
    </>
  );
}

const vendorPayload = ({ parts, ...f }: VendorForm) => ({
  ...f,
  ...addressPartsBody(parts),
  paymentTermsDays: f.paymentTermsDays.trim() === '' ? null : Number(f.paymentTermsDays),
  taxRegistrations: f.taxRegistrations.filter((t) => t.number.trim()),
  contacts: f.contacts.filter((c) => c.name.trim()),
});

/** Vendor 360 and its record (AUT-200): details, bank accounts, documents, approval, POs, bills and how it delivers. */
function VendorDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  // When the drawer opened, for telling expired documents (kept out of render).
  const [now] = useState(() => Date.now());
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.procurement.vendor.manage');
  const canApprove = canAny(user, 'taskflow.procurement.vendor.approve');
  const [data, setData] = useState<Vendor360 | null>(null);
  const [form, setForm] = useState<VendorForm | null>(null);
  const [bank, setBank] = useState<Record<string, string> | null>(null);
  const [doc, setDoc] = useState<{ kind: string; title: string; expiresOn: string; file: File | null } | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    if (!token) return;
    procurementApi.getVendor(id, token).then((r) => (r.success && r.data ? setData(r.data) : setErr(r.message || 'Could not load the vendor')));
  }, [id, token]);
  useEffect(load, [load]);

  const run = async (p: Promise<{ success: boolean; message?: string; data?: Vendor360 }>, after?: () => void) => {
    setErr('');
    const r = await p;
    if (!r.success) return setErr(r.message || 'That did not work');
    if (r.data) setData(r.data);
    after?.();
    onChanged();
  };
  if (!token) return null;
  if (!data) return <Modal title="Vendor" onClose={onClose} wide>{err ? <p className="text-sm text-rose-500">{err}</p> : <ModuleLoader size="block" label="Loading vendor…" />}</Modal>;

  const { account: a, profile: v, stats } = data;
  const startEdit = () =>
    setForm({
      name: a.name,
      industry: a.industry ?? '',
      website: a.website ?? '',
      billingAddress: a.billingAddress ?? '',
      parts: addressPartsOf(a),
      notes: a.notes ?? '',
      paymentTermsDays: v.paymentTermsDays == null ? '' : String(v.paymentTermsDays),
      taxRegistrations: v.taxRegistrations.map((t) => ({ kind: t.kind, number: t.number, country: t.country })),
      contacts: v.contacts.map((c) => ({ name: c.name, email: c.email, phone: c.phone, role: c.role, primary: c.primary })),
    });
  const sentByMe = v.submittedBy && v.submittedBy === user?.id;

  return (
    <Modal title={a.name} onClose={onClose} wide footer={<GhostButton onClick={onClose}>Close</GhostButton>}>
      {err && <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-500">{err}</div>}
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <StatusPill label={v.approvalStatus} tone={vendorTone[v.approvalStatus]} />
        {!v.active && <StatusPill label="deactivated" tone="slate" />}
        {v.paymentTermsDays != null && <span className="text-xs text-[color:var(--text-muted)]">Net {v.paymentTermsDays} days</span>}
        <span className="flex-1" />
        {canApprove && v.approvalStatus === 'pending_approval' && !sentByMe && (
          <>
            <PrimaryButton onClick={() => run(procurementApi.decideVendor(id, 'approve', '', token))}>Approve vendor</PrimaryButton>
            <GhostButton onClick={() => { const why = window.prompt(`Why is ${a.name} not approved?`); if (why) run(procurementApi.decideVendor(id, 'reject', why, token)); }}>Reject</GhostButton>
          </>
        )}
        {canManage && v.approvalStatus === 'rejected' && <GhostButton onClick={() => run(procurementApi.submitVendor(id, token))}>Send for approval again</GhostButton>}
        {canManage && !form && <GhostButton onClick={startEdit}>Edit</GhostButton>}
        {canManage && (v.active ? (
          <GhostButton onClick={() => { const why = window.prompt(`Why deactivate ${a.name}? No new POs or bills can go to it.`); if (why) run(procurementApi.deactivateVendor(id, why, token)); }}>Deactivate</GhostButton>
        ) : (
          <GhostButton onClick={() => run(procurementApi.reactivateVendor(id, token))}>Reactivate</GhostButton>
        ))}
      </div>
      {v.approvalStatus === 'pending_approval' && <p className="text-xs text-amber-600 mb-2">Waiting for approval{sentByMe ? ' by someone else' : ''}. No POs or bills can go to this vendor until then.</p>}
      {v.approvalStatus === 'rejected' && v.decisionNote && <p className="text-xs text-rose-500 mb-2">Not approved: {v.decisionNote}</p>}
      {!v.active && <p className="text-xs text-[color:var(--text-muted)] mb-2">Deactivated {day(v.deactivatedAt)}{v.deactivationReason ? `: ${v.deactivationReason}` : ''}</p>}

      <div className="grid grid-cols-4 gap-2 mb-4">
        {[
          ['POs', `${stats.purchaseOrders} (${stats.openPurchaseOrders} open)`],
          ['Spend', Object.entries(stats.spendByCurrency).map(([c, x]) => money(x.billed, c)).join(' · ') || '—'],
          ['On-time delivery', `${pct(stats.onTimeDeliveryRate)}${stats.lateOpenOrders ? ` · ${stats.lateOpenOrders} late` : ''}`],
          ['Rejected', `${pct(stats.rejectionRate)} of ${stats.unitsAccepted + stats.unitsRejected}`],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-[color:var(--border-subtle)] px-3 py-2">
            <p className="text-[11px] uppercase tracking-wide text-[color:var(--text-muted)]">{label}</p>
            <p className="text-sm font-semibold">{value}</p>
          </div>
        ))}
      </div>

      {form ? (
        <div className="space-y-3 mb-4">
          <VendorDetailsFields form={form} setForm={setForm} />
          <div className="flex gap-2 justify-end">
            <GhostButton onClick={() => setForm(null)}>Cancel</GhostButton>
            <PrimaryButton onClick={() => run(withTaxIdSaveAnyway((ok) => procurementApi.updateVendor(id, { ...vendorPayload(form), ...(ok ? { taxIdConfirmed: true } : {}) }, token)), () => setForm(null))}>Save vendor</PrimaryButton>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm mb-4">
          <p><span className="text-[color:var(--text-muted)]">Tax: </span>{v.taxRegistrations.map((t) => `${t.kind.toUpperCase()} ${t.number}`).join(', ') || '—'}</p>
          <p><span className="text-[color:var(--text-muted)]">Website: </span>{a.website || '—'}</p>
          <p className="col-span-2"><span className="text-[color:var(--text-muted)]">Contacts: </span>{v.contacts.map((c) => [c.name, c.role, c.email, c.phone].filter(Boolean).join(', ') + (c.primary ? ' (main)' : '')).join(' · ') || '—'}</p>
        </div>
      )}

      <div className="mb-4">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Paid into</span>
          {canManage && !bank && <button onClick={() => setBank({ accountName: a.name, bankName: '', accountNumber: '', iban: '', routingType: 'ifsc', routingCode: '' })} className="text-xs text-[color:var(--accent)] hover:underline">{v.bankAccounts.length ? 'Change' : '+ Add'}</button>}
        </div>
        {v.bankAccounts.length === 0 && !bank && <p className="text-xs text-[color:var(--text-muted)]">None yet.</p>}
        {v.bankAccounts.map((b) => (
          <div key={b._id} className="flex items-center gap-3 text-sm py-1">
            <span className="flex-1">{b.accountName} · {b.bankName || 'Bank'} · {revealed[b._id] ?? b.accountNumber} · {b.routingType.toUpperCase()} {b.routingCode}</span>
            {canManage && !revealed[b._id] && (
              <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={async () => { const r = await procurementApi.revealVendorBank(id, b._id, token); if (r.success && r.data) setRevealed({ ...revealed, [b._id]: r.data.iban ? `${r.data.accountNumber} · IBAN ${r.data.iban}` : r.data.accountNumber }); else setErr(r.message || 'Could not show the number'); }}>Show number</button>
            )}
            {canManage && <button className="text-xs text-rose-500 hover:underline" onClick={() => confirm('Remove this bank account?') && run(procurementApi.removeVendorBank(id, b._id, token))}>Remove</button>}
          </div>
        ))}
        {bank && (
          <div className="grid grid-cols-3 gap-2 mt-2">
            <TextInput placeholder="Name on account" value={bank.accountName} onChange={(e) => setBank({ ...bank, accountName: e.target.value })} />
            <TextInput placeholder="Bank" value={bank.bankName} onChange={(e) => setBank({ ...bank, bankName: e.target.value })} />
            <TextInput placeholder="Account number" value={bank.accountNumber} onChange={(e) => setBank({ ...bank, accountNumber: e.target.value })} />
            <Select value={bank.routingType} onChange={(e) => setBank({ ...bank, routingType: e.target.value })}>{ROUTING_TYPES.map((r) => <option key={r} value={r}>{r.toUpperCase()}</option>)}</Select>
            <TextInput placeholder="IFSC / sort code / routing" value={bank.routingCode} onChange={(e) => setBank({ ...bank, routingCode: e.target.value })} />
            <TextInput placeholder="IBAN (optional)" value={bank.iban} onChange={(e) => setBank({ ...bank, iban: e.target.value })} />
            <p className="col-span-2 text-[11px] text-[color:var(--text-muted)] self-center">Payment runs pay into this account. Stored encrypted and shown masked.{v.approvalStatus === 'approved' ? ' If vendor approval is on, the vendor needs approval again.' : ''}</p>
            <div className="flex gap-2 justify-end">
              <GhostButton onClick={() => setBank(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={() => run(procurementApi.addVendorBank(id, bank, token), () => setBank(null))}>Save</PrimaryButton>
            </div>
          </div>
        )}
      </div>

      <div className="mb-4">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Documents</span>
          {canManage && !doc && <button onClick={() => setDoc({ kind: 'registration', title: '', expiresOn: '', file: null })} className="text-xs text-[color:var(--accent)] hover:underline">+ Upload</button>}
        </div>
        {v.documents.length === 0 && !doc && <p className="text-xs text-[color:var(--text-muted)]">None yet.</p>}
        {v.documents.map((d) => (
          <div key={d._id} className="flex items-center gap-3 text-sm py-1">
            <button className="flex-1 text-left text-[color:var(--accent)] hover:underline" onClick={() => procurementApi.openVendorDocument(id, d._id, token)}>{d.title}</button>
            <span className={`text-xs ${d.expiresOn && new Date(d.expiresOn).getTime() < now ? 'text-rose-500' : 'text-[color:var(--text-muted)]'}`}>
              {d.kind.replace('_', ' ')}
              {d.expiresOn ? (new Date(d.expiresOn).getTime() < now ? ` · expired ${day(d.expiresOn)}` : ` · expires ${day(d.expiresOn)}`) : ''}
            </span>
            {canManage && <button className="text-xs text-rose-500 hover:underline" onClick={() => confirm(`Remove ${d.title}?`) && run(procurementApi.removeVendorDocument(id, d._id, token))}>Remove</button>}
          </div>
        ))}
        {doc && (
          <div className="grid grid-cols-[140px_1fr_140px] gap-2 mt-2">
            <Select value={doc.kind} onChange={(e) => setDoc({ ...doc, kind: e.target.value })}>{DOC_KINDS.map((k) => <option key={k} value={k}>{k.replace('_', ' ')}</option>)}</Select>
            <TextInput placeholder="Title (optional)" value={doc.title} onChange={(e) => setDoc({ ...doc, title: e.target.value })} />
            <TextInput type="date" aria-label="Expires on" value={doc.expiresOn} onChange={(e) => setDoc({ ...doc, expiresOn: e.target.value })} />
            <input type="file" className="col-span-2 text-sm" accept=".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx" onChange={(e) => setDoc({ ...doc, file: e.target.files?.[0] ?? null })} />
            <div className="flex gap-2 justify-end">
              <GhostButton onClick={() => setDoc(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={() => (doc.file ? run(procurementApi.addVendorDocument(id, { kind: doc.kind, title: doc.title || undefined, expiresOn: doc.expiresOn || undefined }, doc.file, token), () => setDoc(null)) : setErr('Choose a file'))}>Upload</PrimaryButton>
            </div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">Purchase orders</p>
          {data.purchaseOrders.length === 0 ? <p className="text-xs text-[color:var(--text-muted)]">None.</p> : data.purchaseOrders.slice(0, 10).map((p) => (
            <p key={p._id} className="text-sm flex justify-between gap-2"><span>{p.poNumber} · {p.status.replace('_', ' ')}</span><span className="tabular-nums">{money(p.total, p.currency)}</span></p>
          ))}
        </div>
        <div>
          <p className="text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)] mb-1">Bills</p>
          {data.bills.length === 0 ? <p className="text-xs text-[color:var(--text-muted)]">None.</p> : data.bills.slice(0, 10).map((b) => (
            <p key={b._id} className="text-sm flex justify-between gap-2"><span>{b.number} · {b.status.replace('_', ' ')}</span><span className="tabular-nums">{money(b.total, b.currency)}</span></p>
          ))}
        </div>
      </div>
    </Modal>
  );
}

export function ProcurementVendors() {
  const { token, user } = useAuth();
  const canManage = canAny(user, 'taskflow.procurement.vendor.manage');
  const [rows, setRows] = useState<VendorListRow[]>([]);
  const [editing, setEditing] = useState<VendorForm | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    if (!token) return;
    procurementApi.listVendors(token).then((r) => { setLoading(false); if (r.success && r.data) setRows(r.data); });
  }, [token]);
  useEffect(load, [load]);

  const save = async () => {
    if (!token || !editing) return;
    if (!editing.name.trim()) return alert('Name required');
    const res = await withTaxIdSaveAnyway((ok) => procurementApi.createVendor({ ...vendorPayload(editing), ...(ok ? { taxIdConfirmed: true } : {}) }, token));
    if (res.success) { setEditing(null); load(); } else alert(res.message);
  };
  const shown = rows.filter((v) => showInactive || v.vendor?.active !== false);

  return (
    <SectionPage
      title="Vendors"
      subtitle="Vendor master shared with CRM: tax, bank, payment terms, contacts, documents, approval and delivery record."
      toolbar={
        <div className="flex gap-2 items-center">
          <label className="text-xs flex items-center gap-1"><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />Show deactivated</label>
          {canManage && <PrimaryButton onClick={() => setEditing({ ...emptyVendor })}>+ Add vendor</PrimaryButton>}
        </div>
      }
    >
      {loading ? <ModuleLoader size="block" label="Loading vendors…" /> : shown.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No vendors yet.</p>
      ) : (
        tableWrap(
          <>
            <thead className="text-[11px] uppercase tracking-wider text-[color:var(--text-muted)]">
              <tr><th className="text-left px-4 py-2.5 font-medium">Vendor</th><th className="text-left px-4 py-2.5 font-medium">Status</th><th className="text-left px-4 py-2.5 font-medium">Tax ID</th><th className="text-left px-4 py-2.5 font-medium">Terms</th><th className="text-left px-4 py-2.5 font-medium">Contact</th></tr>
            </thead>
            <tbody>
              {shown.map((v) => (
                <tr key={v._id} className="border-t border-[color:var(--border-subtle)] hover:bg-[color:var(--bg-page)] cursor-pointer" onClick={() => setOpen(v._id)}>
                  <td className="px-4 py-2.5 font-medium">{v.name}<p className="text-[11px] font-normal text-[color:var(--text-muted)]">{[v.industry, v.website].filter(Boolean).join(' · ')}</p></td>
                  <td className="px-4 py-2.5">
                    <StatusPill label={v.vendor?.approvalStatus ?? 'approved'} tone={vendorTone[v.vendor?.approvalStatus ?? 'approved']} />
                    {v.vendor?.active === false && <span className="ml-1"><StatusPill label="deactivated" tone="slate" /></span>}
                    {(v.vendor?.expiredDocuments?.length ?? 0) > 0 && <p className="text-[11px] text-rose-500 mt-1">Expired: {v.vendor!.expiredDocuments!.map((k) => k.replace('_', ' ')).join(', ')}</p>}
                  </td>
                  <td className="px-4 py-2.5">{v.vendor?.taxRegistrations[0] ? `${v.vendor.taxRegistrations[0].kind.toUpperCase()} ${v.vendor.taxRegistrations[0].number}` : '—'}</td>
                  <td className="px-4 py-2.5">{v.vendor?.paymentTermsDays != null ? `Net ${v.vendor.paymentTermsDays}` : 'Net 30'}</td>
                  <td className="px-4 py-2.5">{v.vendor?.primaryContact ? [v.vendor.primaryContact.name, v.vendor.primaryContact.email].filter(Boolean).join(', ') : '—'}</td>
                </tr>
              ))}
            </tbody>
          </>
        )
      )}

      {editing && (
        <Modal title="Add vendor" wide onClose={() => setEditing(null)} footer={<><GhostButton onClick={() => setEditing(null)}>Cancel</GhostButton><PrimaryButton onClick={save}>Save</PrimaryButton></>}>
          <div className="space-y-3"><VendorDetailsFields form={editing} setForm={setEditing} /></div>
          <p className="text-xs text-[color:var(--text-muted)] mt-2">Add bank accounts and documents from the vendor once it is saved.</p>
        </Modal>
      )}
      {open && <VendorDrawer id={open} onClose={() => setOpen(null)} onChanged={load} />}
    </SectionPage>
  );
}
