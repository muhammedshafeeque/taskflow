/**
 * Add standard taxes (AUT-267): the starter GST and VAT rules for the company's country (lists/taxRules.json, kept by
 * hand with the official page and the day each rate was checked). An administrator ticks the ones to add; nothing is
 * added on its own. Each added rule keeps its source and date, and a note to check it with an accountant.
 */
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { BillingTaxRule } from './models/billingTaxRule.model';
import { createTaxRule } from './billing.service';
import file from '../core/referenceData/lists/taxRules.json';

export interface StandardTax {
  key: string;
  country: string;
  name: string;
  code: string;
  rate: number;
  components?: Array<{ name: string; rate: number }>;
  jurisdiction?: string;
  validFrom?: string;
  note?: string;
  source: string;
  checkedOn: string;
}

export const STANDARD_TAXES = (file as unknown as { rules: StandardTax[] }).rules;

/** The starter rules for the workspace's country, with which ones it already has. */
export async function standardTaxesFor(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('countryCode').lean();
  const country = company?.countryCode ?? null;
  const rules = country ? STANDARD_TAXES.filter((t) => t.country === country) : [];
  const existing = await BillingTaxRule.find({ taskflowOrganizationId: orgOid }).select('code standardKey').lean();
  return {
    country,
    rules: rules.map((t) => ({ ...t, added: existing.some((e) => e.standardKey === t.key || e.code === t.code) })),
  };
}

/** Add the ticked starter rules. Rules the workspace already has (same key or code) are skipped. */
export async function addStandardTaxes(workspaceId: string | null | undefined, keys: unknown) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const wanted = Array.isArray(keys) ? keys.map(String) : [];
  if (!wanted.length) throw new ApiError(400, 'Tick at least one tax to add');
  const { country, rules } = await standardTaxesFor(workspaceId);
  const unknown = wanted.filter((k) => !rules.some((r) => r.key === k));
  if (unknown.length) throw new ApiError(400, `These are not standard taxes for ${country ?? 'your company’s country'}: ${unknown.join(', ')}`);
  const added: string[] = [];
  const skipped: string[] = [];
  for (const r of rules.filter((x) => wanted.includes(x.key))) {
    if (r.added) {
      skipped.push(r.code);
      continue;
    }
    const doc = await createTaxRule(String(orgOid), {
      name: r.name,
      code: r.code,
      rate: r.rate,
      components: r.components,
      jurisdiction: r.jurisdiction,
      validFrom: r.validFrom ?? null,
      notes: `${r.note ? `${r.note}. ` : ''}Rate checked on ${r.checkedOn} at ${r.source}. Check with your accountant.`,
    });
    await BillingTaxRule.updateOne({ _id: doc._id }, { $set: { standardKey: r.key, sourceUrl: r.source, checkedOn: r.checkedOn } });
    added.push(r.code);
  }
  return { added, skipped };
}
