/**
 * Codes for countries and regions saved as text before AUT-258 and AUT-259. The text is never changed or lost: a
 * code is added beside it only where the match is certain, and the rest is listed for someone to fix.
 */
import mongoose from 'mongoose';
import { CrmLead } from '../../crm/models/crmLead.model';
import { CrmTerritory } from '../../crm/territories/territories.service';
import { CrmLeadAssignment } from '../../crm/leads/leadAssignment';
import { CoreCompanySettings } from '../models/coreCompanySettings.model';
import { hasRegions, placeCodes, resolveCountry, resolveRegion } from './places';

const MARKER = 'place-codes-v1';
type Oid = mongoose.Types.ObjectId;

/** Add codes to leads and company settings that have text but no code. Returns how many records changed. */
export async function matchPlaceCodes(orgOid?: Oid): Promise<{ leads: number; companies: number }> {
  const scope = orgOid ? { taskflowOrganizationId: orgOid } : {};
  let leads = 0;
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  const cursor = CrmLead.find({ ...scope, $or: [{ country: { $nin: [null, ''] }, countryCode: { $in: [null, ''] } }, { region: { $nin: [null, ''] }, regionCode: { $in: [null, ''] } }] })
    .select('country countryCode region regionCode')
    .lean()
    .cursor();
  for await (const l of cursor) {
    const c = placeCodes({ country: l.country, countryCode: (l as { countryCode?: string }).countryCode, region: l.region, regionCode: (l as { regionCode?: string }).regionCode });
    const set: Record<string, string> = {};
    if (c.countryCode && c.countryCode !== (l as { countryCode?: string }).countryCode) set.countryCode = c.countryCode;
    if (c.regionCode && c.regionCode !== (l as { regionCode?: string }).regionCode) set.regionCode = c.regionCode;
    if (!Object.keys(set).length) continue;
    leads++;
    ops.push({ updateOne: { filter: { _id: l._id }, update: { $set: set } } });
    if (ops.length >= 500) await CrmLead.bulkWrite(ops.splice(0) as never);
  }
  if (ops.length) await CrmLead.bulkWrite(ops as never);

  let companies = 0;
  for (const s of await CoreCompanySettings.find({ ...scope, $or: [{ country: { $nin: [null, ''] }, countryCode: { $in: [null, ''] } }, { state: { $nin: [null, ''] }, stateCode: { $in: [null, ''] } }] }).select('country countryCode state stateCode').lean()) {
    const c = placeCodes({ country: s.country, countryCode: s.countryCode, region: s.state, regionCode: s.stateCode });
    const set: Record<string, string> = {};
    if (c.countryCode && c.countryCode !== s.countryCode) set.countryCode = c.countryCode;
    if (c.regionCode && c.regionCode !== s.stateCode) set.stateCode = c.regionCode;
    if (!Object.keys(set).length) continue;
    companies++;
    await CoreCompanySettings.updateOne({ _id: s._id }, { $set: set });
  }
  return { leads, companies };
}

/** Once per server, at start-up: codes for what was saved before. Safe to run again. */
export async function migratePlaceCodesIfNeeded(): Promise<void> {
  const done = mongoose.connection.collection<{ _id: string; at: Date; result?: unknown }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return;
  const result = await matchPlaceCodes();
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), result } }, { upsert: true });
  if (result.leads || result.companies) console.log(`[migrate] place codes: ${result.leads} leads, ${result.companies} company profiles`);
}

export interface UnmatchedPlace {
  /** Where it is used. */
  where: 'lead' | 'company' | 'territory' | 'assignment rule';
  field: 'country' | 'region';
  value: string;
  /** Leads with this value, or the territory or rule's name. */
  count?: number;
  name?: string;
}

/** Country and region text in this workspace that matches no code for certain, so someone can correct it. */
export async function unmatchedPlaces(orgOid: Oid): Promise<UnmatchedPlace[]> {
  const out: UnmatchedPlace[] = [];
  const [countries, regions] = await Promise.all([
    CrmLead.aggregate<{ _id: string; n: number }>([
      { $match: { taskflowOrganizationId: orgOid, country: { $nin: [null, ''] }, countryCode: { $in: [null, ''] } } },
      { $group: { _id: '$country', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 200 },
    ]),
    CrmLead.aggregate<{ _id: { country: string; countryCode: string; region: string }; n: number }>([
      { $match: { taskflowOrganizationId: orgOid, region: { $nin: [null, ''] }, regionCode: { $in: [null, ''] } } },
      { $group: { _id: { country: '$country', countryCode: '$countryCode', region: '$region' }, n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 200 },
    ]),
  ]);
  for (const c of countries) out.push({ where: 'lead', field: 'country', value: c._id, count: c.n });
  for (const r of regions) {
    // A region in a country with no list of regions can't be matched, and is fine as text.
    const country = r._id.countryCode || resolveCountry(r._id.country)?.iso2;
    if (!country || !hasRegions(country)) continue;
    out.push({ where: 'lead', field: 'region', value: r._id.region, count: r.n });
  }
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('country countryCode state stateCode').lean();
  if (company?.country && !company.countryCode) out.push({ where: 'company', field: 'country', value: company.country });
  const companyCountry = company?.countryCode || resolveCountry(company?.country)?.iso2;
  if (company?.state && !company.stateCode && companyCountry && hasRegions(companyCountry)) out.push({ where: 'company', field: 'region', value: company.state });
  for (const t of await CrmTerritory.find({ taskflowOrganizationId: orgOid }).select('name match').lean()) {
    for (const v of t.match?.countries ?? []) if (!resolveCountry(v)) out.push({ where: 'territory', field: 'country', value: v, name: t.name });
    const tc = (t.match?.countries ?? []).map((v) => resolveCountry(v)?.iso2).filter(Boolean) as string[];
    for (const v of t.match?.regions ?? []) if (!resolveRegion(null, v) && !tc.some((c) => resolveRegion(c, v))) out.push({ where: 'territory', field: 'region', value: v, name: t.name });
  }
  const rules = await CrmLeadAssignment.findOne({ taskflowOrganizationId: orgOid }).select('rules.name rules.match.countries').lean();
  for (const r of ((rules?.rules ?? []) as unknown as Array<{ name: string; match?: { countries?: string[] } }>)) {
    for (const v of r.match?.countries ?? []) if (!resolveCountry(v)) out.push({ where: 'assignment rule', field: 'country', value: v, name: r.name });
  }
  return out;
}

