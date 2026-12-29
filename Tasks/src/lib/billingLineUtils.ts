import { activeChoices } from './pickLists';
import type { BillingInvoiceLineType } from './api';

export type InvoiceLineDraft = {
  description: string;
  category: string;
  billingType: BillingInvoiceLineType;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  discountPercent: number;
  periodStart: string;
  periodEnd: string;
  hsnSac: string;
  /** Unit of the quantity (AUT-269); empty for no unit. */
  unit?: string;
};

export const INVOICE_CATEGORIES = ['Frontend', 'Backend', 'Mobile', 'Integration', 'DevOps', 'QA', 'Design', 'Support', 'Other'];

/** AUT-245: line categories are a workspace pick list; these are its defaults. `keep` adds the line's own value. */
export const lineCategories = (keep?: string | null) => activeChoices('billing.line_category', INVOICE_CATEGORIES, keep);

export const INVOICE_LINE_PRESETS: Array<{
  label: string;
  line: Partial<InvoiceLineDraft>;
}> = [
  { label: 'T&M — development hours', line: { description: 'Development services', category: 'Backend', billingType: 'hourly', quantity: 8 } },
  { label: 'Monthly retainer', line: { description: 'Monthly retainer — support & maintenance', category: 'Support', billingType: 'retainer', quantity: 1 } },
  { label: 'AMC annual', line: { description: 'Annual maintenance contract', category: 'Support', billingType: 'amc', quantity: 12 } },
  { label: 'Support block', line: { description: 'Prepaid support block', category: 'Support', billingType: 'support', quantity: 10 } },
  { label: 'Milestone delivery', line: { description: 'Phase delivery milestone', category: 'Other', billingType: 'milestone', quantity: 1 } },
  { label: 'Expense reimbursement', line: { description: 'Reimbursable expense', category: 'Other', billingType: 'expense', quantity: 1 } },
];

export function emptyInvoiceLine(taxRate = 0): InvoiceLineDraft {
  return {
    description: '',
    category: '',
    billingType: 'hourly',
    quantity: 8,
    unitPrice: 0,
    taxRate,
    discountPercent: 0,
    periodStart: '',
    periodEnd: '',
    hsnSac: '',
  };
}

export function invoiceLineAmount(line: InvoiceLineDraft): number {
  const unitary = ['milestone', 'retainer', 'amc'].includes(line.billingType);
  const qty = unitary && !(line.quantity > 0) ? 1 : Math.max(0, line.quantity || 0);
  const gross = qty * Math.max(0, line.unitPrice || 0);
  const discount = Math.min(100, Math.max(0, line.discountPercent || 0));
  return Math.round(gross * (1 - discount / 100) * 100) / 100;
}

export function invoiceLineTax(line: InvoiceLineDraft): number {
  return Math.round(invoiceLineAmount(line) * (Math.max(0, line.taxRate) / 100) * 100) / 100;
}

export function qtyLabel(type: BillingInvoiceLineType): string {
  if (type === 'hourly' || type === 'support') return 'Hours';
  if (type === 'retainer' || type === 'amc') return 'Months';
  if (type === 'milestone') return 'Qty';
  return 'Qty';
}

export function rateLabel(type: BillingInvoiceLineType): string {
  if (type === 'hourly' || type === 'support') return 'Rate / hr';
  if (type === 'retainer' || type === 'amc') return 'Monthly fee';
  if (type === 'milestone') return 'Milestone fee';
  if (type === 'expense') return 'Amount';
  return 'Unit price';
}

export function billingTypeLabel(type?: BillingInvoiceLineType | string): string {
  switch (type) {
    case 'hourly':
      return 'Time & materials';
    case 'fixed':
      return 'Fixed fee';
    case 'milestone':
      return 'Milestone';
    case 'retainer':
      return 'Retainer';
    case 'amc':
      return 'AMC';
    case 'support':
      return 'Support block';
    case 'expense':
      return 'Expense';
    default:
      return 'Fixed fee';
  }
}

/**
 * Totals as the server works them out (AUT-149): lines at the chosen tax rule's rate follow that rule, so with an
 * inclusive rule the price already holds the tax and the net is worked out from it. Other lines add tax on top.
 */
export function invoiceTotals(lines: InvoiceLineDraft[], rule?: { rate: number; inclusive?: boolean; components?: { name: string; rate: number }[] } | null) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  let subtotal = 0;
  let taxTotal = 0;
  let ruleTax = 0;
  for (const l of lines) {
    const priced = invoiceLineAmount(l);
    const byRule = rule && rule.rate > 0 && r2(Number(l.taxRate) || 0) === r2(rule.rate);
    if (byRule && rule.inclusive) {
      const net = r2(priced / (1 + rule.rate / 100));
      subtotal += net;
      taxTotal += r2(priced - net);
      ruleTax += r2(priced - net);
    } else if (byRule) {
      subtotal += priced;
      taxTotal += r2((priced * rule.rate) / 100);
      ruleTax += r2((priced * rule.rate) / 100);
    } else {
      subtotal += priced;
      taxTotal += invoiceLineTax(l);
    }
  }
  const parts = rule?.components?.length && ruleTax > 0
    ? rule.components.map((c) => ({ name: c.name, rate: c.rate, amount: r2((ruleTax * c.rate) / (rule.rate || 1)) }))
    : [];
  return { subtotal: r2(subtotal), taxTotal: r2(taxTotal), total: r2(subtotal + taxTotal), parts };
}

export function linesToPayload(lines: InvoiceLineDraft[]) {
  return lines
    .filter((l) => l.description.trim())
    .map((l) => ({
      description: l.description.trim(),
      category: l.category || undefined,
      billingType: l.billingType,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      taxRate: l.taxRate,
      discountPercent: l.discountPercent || undefined,
      periodStart: l.periodStart || undefined,
      periodEnd: l.periodEnd || undefined,
      hsnSac: l.hsnSac || undefined,
      unit: l.unit || undefined,
      amount: invoiceLineAmount(l),
      sourceType: 'manual' as const,
    }));
}

export function lineFromApi(line: {
  description?: string;
  category?: string;
  billingType?: BillingInvoiceLineType;
  quantity?: number;
  unitPrice?: number;
  taxRate?: number;
  discountPercent?: number;
  periodStart?: string;
  periodEnd?: string;
  hsnSac?: string;
  unit?: string;
}): InvoiceLineDraft {
  return {
    description: line.description ?? '',
    category: line.category ?? '',
    billingType: line.billingType ?? 'fixed',
    quantity: line.quantity ?? 1,
    unitPrice: line.unitPrice ?? 0,
    taxRate: line.taxRate ?? 0,
    discountPercent: line.discountPercent ?? 0,
    periodStart: line.periodStart ? line.periodStart.slice(0, 10) : '',
    periodEnd: line.periodEnd ? line.periodEnd.slice(0, 10) : '',
    hsnSac: line.hsnSac ?? '',
    unit: line.unit ?? '',
  };
}
