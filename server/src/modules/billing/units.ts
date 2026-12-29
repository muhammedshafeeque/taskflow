/**
 * Units of measure (AUT-269) for quotation, invoice and purchase order lines, so "10" reads as "10 hours" or
 * "5 licences". An AUT-245 pick list: companies add, rename and hide units. Each unit carries its UN/ECE
 * Recommendation 20 code (used on electronic invoices) and, where one fits, India's GST unit quantity code (UQC).
 * About 15 common units start switched on; the rest are there to switch on.
 *
 * The codes are written from the published lists. UN/ECE's terms of reuse for Recommendation 20 were not found, so
 * only the codes themselves are used, and they should be confirmed on unece.org before electronic invoicing relies
 * on them. Lines saved before have no unit and look as they did.
 */
import mongoose from 'mongoose';
import { registerPickList, pickListOptions } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

export const UNIT_LIST = 'billing.unit';

/** [key, name, plural, UN/ECE code, GST UQC, on at first, time unit] */
const UNITS: Array<[string, string, string, string, string, boolean, boolean]> = [
  ['hour', 'Hour', 'hours', 'HUR', '', true, true],
  ['day', 'Day', 'days', 'DAY', '', true, true],
  ['week', 'Week', 'weeks', 'WEE', '', true, true],
  ['month', 'Month', 'months', 'MON', '', true, true],
  ['year', 'Year', 'years', 'ANN', '', true, true],
  ['each', 'Each', 'each', 'C62', 'NOS', true, false],
  ['licence', 'Licence', 'licences', 'C62', 'NOS', true, false],
  ['user', 'User', 'users', 'C62', 'NOS', true, false],
  ['set', 'Set', 'sets', 'SET', 'SET', true, false],
  ['piece', 'Piece', 'pieces', 'H87', 'PCS', true, false],
  ['box', 'Box', 'boxes', 'BX', 'BOX', true, false],
  ['kg', 'Kilogram', 'kg', 'KGM', 'KGS', true, false],
  ['metre', 'Metre', 'metres', 'MTR', 'MTR', true, false],
  ['litre', 'Litre', 'litres', 'LTR', 'LTR', true, false],
  ['service', 'Service', 'services', 'C62', 'OTH', true, false],
  ['minute', 'Minute', 'minutes', 'MIN', '', false, true],
  ['gram', 'Gram', 'g', 'GRM', 'GMS', false, false],
  ['tonne', 'Tonne', 'tonnes', 'TNE', 'TON', false, false],
  ['square_metre', 'Square metre', 'm²', 'MTK', 'SQM', false, false],
  ['kilometre', 'Kilometre', 'km', 'KMT', 'KME', false, false],
  ['pair', 'Pair', 'pairs', 'PR', 'PRS', false, false],
  ['dozen', 'Dozen', 'dozen', 'DZN', 'DOZ', false, false],
  ['bottle', 'Bottle', 'bottles', 'C62', 'BTL', false, false],
];

const SHORT: Record<string, string> = {
  hour: 'hrs', day: 'days', week: 'wks', month: 'mo', year: 'yr', each: 'ea', licence: 'lic', user: 'users', set: 'set',
  piece: 'pcs', box: 'box', kg: 'kg', metre: 'm', litre: 'L', service: 'svc', minute: 'min', gram: 'g', tonne: 't',
  square_metre: 'm²', kilometre: 'km', pair: 'pr', dozen: 'doz', bottle: 'btl',
};

export const UNIT_DEFAULTS = UNITS.map(([key, label, plural, unece, uqc, on, time]) => ({
  key,
  label,
  active: on,
  props: { short: SHORT[key] ?? '', plural, unece, uqc, time },
}));

const KEY = /^[a-z0-9][a-z0-9_]{0,39}$/;
/** A unit as saved on a line: the option's key, trimmed. Empty means no unit. */
export function cleanUnit(v: unknown): string | undefined {
  const s = String(v ?? '').trim().toLowerCase();
  return s && KEY.test(s) ? s : undefined;
}

export type UnitNames = Map<string, { label: string; plural: string }>;
type Names = UnitNames;
const DEFAULT_NAMES: Names = new Map(UNIT_DEFAULTS.map((u) => [u.key, { label: u.label.toLowerCase(), plural: u.props.plural }]));

/** How a workspace names its units, for documents. */
export async function unitNames(orgId: unknown): Promise<Names> {
  const out = new Map(DEFAULT_NAMES);
  for (const o of await pickListOptions(orgId, UNIT_LIST)) out.set(o.key, { label: o.label.toLowerCase(), plural: String(o.props?.plural || o.label.toLowerCase()) });
  return out;
}

/** "10 hours", "1 licence"; without a unit, null so the caller keeps its old wording. */
export function quantityWithUnit(qty: number, unit: string | undefined | null, names: Names = DEFAULT_NAMES): string | null {
  if (!unit) return null;
  const n = names.get(unit);
  const word = !n ? unit.replace(/_/g, ' ') : Math.abs(qty - 1) < 1e-9 ? n.label : n.plural;
  return `${Math.round(qty * 100) / 100} ${word}`;
}

registerPickList({
  key: UNIT_LIST,
  module: 'billing',
  label: 'Units',
  description: 'Units for the quantity on quotation, invoice and purchase order lines, with their UN/ECE and GST codes for electronic invoices.',
  defaults: UNIT_DEFAULTS,
  properties: [
    { key: 'short', label: 'Short form', type: 'text', help: 'For narrow columns, e.g. hrs.' },
    { key: 'plural', label: 'Plural', type: 'text', help: 'How the unit reads for more than one, e.g. hours.' },
    { key: 'unece', label: 'UN/ECE code', type: 'text', help: 'Recommendation 20 code used on electronic invoices, e.g. HUR for hour.' },
    { key: 'uqc', label: 'GST unit code (UQC)', type: 'text', help: 'India’s GST unit quantity code, e.g. NOS or BOX.' },
    { key: 'time', label: 'Time unit', type: 'flag', help: 'Hourly lines and time sheets use time units.' },
  ],
  manage: [TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING.INVOICE.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE],
  usage: async (orgId: mongoose.Types.ObjectId, key: string) => {
    const [{ BillingInvoice }, { CrmQuote }, { PurchaseOrder }] = await Promise.all([
      import('./models/billingInvoice.model'),
      import('../crm/models/crmQuote.model'),
      import('../procurement/models/purchaseOrder.model'),
    ]);
    const [a, b, c] = await Promise.all([
      BillingInvoice.countDocuments({ taskflowOrganizationId: orgId, 'lines.unit': key }),
      CrmQuote.countDocuments({ taskflowOrganizationId: orgId, 'lineItems.unit': key }),
      PurchaseOrder.countDocuments({ taskflowOrganizationId: orgId, 'lines.unit': key }),
    ]);
    return a + b + c;
  },
  replace: async (orgId: mongoose.Types.ObjectId, from: string, to: string) => {
    const [{ BillingInvoice }, { CrmQuote }, { PurchaseOrder }] = await Promise.all([
      import('./models/billingInvoice.model'),
      import('../crm/models/crmQuote.model'),
      import('../procurement/models/purchaseOrder.model'),
    ]);
    await BillingInvoice.updateMany({ taskflowOrganizationId: orgId, 'lines.unit': from }, { $set: { 'lines.$[l].unit': to } }, { arrayFilters: [{ 'l.unit': from }] });
    await CrmQuote.updateMany({ taskflowOrganizationId: orgId, 'lineItems.unit': from }, { $set: { 'lineItems.$[l].unit': to } }, { arrayFilters: [{ 'l.unit': from }] });
    await PurchaseOrder.updateMany({ taskflowOrganizationId: orgId, 'lines.unit': from }, { $set: { 'lines.$[l].unit': to } }, { arrayFilters: [{ 'l.unit': from }] });
  },
});
