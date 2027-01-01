/**
 * AUT-195: a workspace's legal entities and branches. The first one is made from the company profile, so every
 * workspace has a default entity that documents can name.
 */
import mongoose from 'mongoose';
import { taxRegistrationProblems } from '../../shared/taxIds';
import { assertTaxIdsLookRight } from '../../shared/taxIdsAssert';
import { resolveCountry, resolveRegion } from './referenceData/places';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { logAudit } from '../auditLogs/logAudit';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { LegalEntity, TAX_REGISTRATION_TYPES, type ILegalEntity, type TaxRegistrationType } from './models/legalEntity.model';

const oid = (id: string) => new mongoose.Types.ObjectId(id);
const str = (v: unknown, max = 300) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max) || undefined);

/** GSTIN and PAN have a fixed shape; other registrations are only checked for being present. */
const TAX_SHAPES: Partial<Record<TaxRegistrationType, RegExp>> = {
  GSTIN: /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
  PAN: /^[A-Z]{5}[0-9]{4}[A-Z]$/,
};

type EntityRow = ILegalEntity & { _id: mongoose.Types.ObjectId };

/** What the browser sees: bank account numbers as their last four digits unless asked for in full. */
function view(e: EntityRow, reveal = false) {
  return {
    ...e,
    _id: String(e._id),
    bankAccounts: (e.bankAccounts ?? []).map(({ accountNumberEnc, ...b }) => ({
      ...b,
      _id: b._id ? String(b._id) : undefined,
      accountNumberMasked: b.accountLast4 ? `•••• ${b.accountLast4}` : undefined,
      ...(reveal && accountNumberEnc ? { accountNumber: decryptSecret(accountNumberEnc) } : {}),
    })),
    // Tax IDs that look wrong for the country, saved before the check or with "Save anyway" (AUT-366).
    taxWarnings: entityTaxProblems(e.taxRegistrations ?? [], e.address ?? {}),
  };
}

/** The first entity, from the company profile, when the workspace has none yet. */
export async function ensureDefaultEntity(orgId: string, userId?: string) {
  if (await LegalEntity.exists({ taskflowOrganizationId: oid(orgId) })) return;
  const c = await CoreCompanySettings.findOne({ taskflowOrganizationId: oid(orgId) }).lean();
  if (!c) return;
  try {
    await LegalEntity.create({
      taskflowOrganizationId: oid(orgId),
      name: c.companyName,
      legalName: c.legalName || c.companyName,
      isDefault: true,
      address: { line1: c.address, city: c.city, country: c.country },
      taxRegistrations: c.taxId ? [{ type: 'OTHER', number: c.taxId, label: 'Tax ID' }] : [],
      logoUrl: c.logoUrl,
      defaultCurrencyCode: c.baseCurrencyCode,
      website: c.website,
      ...(userId && mongoose.Types.ObjectId.isValid(userId) ? { createdBy: oid(userId) } : {}),
    });
  } catch (err) {
    // Two requests on a new workspace: the other one made it.
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

export async function listLegalEntities(orgId: string, opts: { includeArchived?: boolean; reveal?: boolean } = {}) {
  await ensureDefaultEntity(orgId);
  const rows = (await LegalEntity.find({ taskflowOrganizationId: oid(orgId), ...(opts.includeArchived ? {} : { archived: { $ne: true } }) })
    .sort({ isDefault: -1, name: 1 })
    .lean()) as EntityRow[];
  return rows.map((e) => view(e, opts.reveal));
}

export async function getLegalEntity(orgId: string, id: string, opts: { reveal?: boolean } = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(404, 'Legal entity not found');
  const e = (await LegalEntity.findOne({ _id: id, taskflowOrganizationId: oid(orgId) }).lean()) as EntityRow | null;
  if (!e) throw new ApiError(404, 'Legal entity not found');
  return view(e, opts.reveal);
}

/** Clean what the form sent into fields to save. Bank account numbers are encrypted; a blank one keeps the old. */
function clean(input: Record<string, unknown>, existing?: EntityRow | null) {
  const set: Record<string, unknown> = {};
  for (const k of ['name', 'legalName', 'logoUrl', 'email', 'phone', 'website'] as const) if (input[k] !== undefined) set[k] = str(input[k]);
  if (input.name !== undefined && !set.name) throw new ApiError(400, 'Name is required');
  if (input.defaultCurrencyCode !== undefined) set.defaultCurrencyCode = str(input.defaultCurrencyCode, 3)?.toUpperCase();
  if (input.address !== undefined) {
    const a = (input.address ?? {}) as Record<string, unknown>;
    set.address = Object.fromEntries((['line1', 'line2', 'city', 'state', 'stateCode', 'postalCode', 'country'] as const).map((k) => [k, str(a[k], 200)]).filter(([, v]) => v !== undefined));
  }
  if (input.taxRegistrations !== undefined) {
    const list = Array.isArray(input.taxRegistrations) ? input.taxRegistrations : [];
    set.taxRegistrations = list.map((t) => {
      const r = t as Record<string, unknown>;
      const type = String(r.type ?? '').toUpperCase() as TaxRegistrationType;
      if (!TAX_REGISTRATION_TYPES.includes(type)) throw new ApiError(400, `Tax registration type must be one of: ${TAX_REGISTRATION_TYPES.join(', ')}`);
      const number = String(r.number ?? '').trim().toUpperCase().replace(/\s+/g, '');
      if (!number) throw new ApiError(400, `Enter the ${type} number`);
      if (TAX_SHAPES[type] && !TAX_SHAPES[type]!.test(number)) throw new ApiError(400, `${number} isn't a valid ${type}`);
      return { type, number, ...(str(r.label) ? { label: str(r.label) } : {}) };
    });
  }
  if (input.bankAccounts !== undefined) {
    const list = Array.isArray(input.bankAccounts) ? input.bankAccounts : [];
    const old = new Map((existing?.bankAccounts ?? []).map((b) => [String(b._id), b]));
    set.bankAccounts = list.map((raw) => {
      const b = raw as Record<string, unknown>;
      const prev = b._id ? old.get(String(b._id)) : undefined;
      const digits = String(b.accountNumber ?? '').replace(/\s+/g, '');
      if (!digits && !prev?.accountNumberEnc) throw new ApiError(400, 'Enter the bank account number');
      return {
        ...(prev?._id ? { _id: prev._id } : {}),
        label: str(b.label),
        bankName: str(b.bankName),
        accountName: str(b.accountName),
        accountNumberEnc: digits ? encryptSecret(digits) : prev?.accountNumberEnc,
        accountLast4: digits ? digits.slice(-4) : prev?.accountLast4,
        ifsc: str(b.ifsc, 20)?.toUpperCase(),
        swift: str(b.swift, 20)?.toUpperCase(),
        iban: str(b.iban, 40)?.toUpperCase().replace(/\s+/g, ''),
        routingNumber: str(b.routingNumber, 20),
        currencyCode: str(b.currencyCode, 3)?.toUpperCase(),
        isDefault: Boolean(b.isDefault),
      };
    });
  }
  // AUT-366: a tax ID that doesn't look right for the entity's country needs "Save anyway"; ones saved before don't.
  if (set.taxRegistrations) {
    const address = (set.address ?? existing?.address ?? {}) as { country?: string; state?: string; stateCode?: string };
    assertTaxIdsLookRight(entityTaxProblems(set.taxRegistrations as EntityRow['taxRegistrations'], address), {
      confirmed: input.taxIdConfirmed,
      before: (existing?.taxRegistrations ?? []).map((t) => t.number),
      field: 'taxRegistrations',
    });
  }
  return set;
}

/** Format problems of an entity's tax registrations for its address's country and state (AUT-366). */
export function entityTaxProblems(regs: Array<{ type: string; number: string }>, address: { country?: string; state?: string; stateCode?: string }) {
  const country = resolveCountry(address.country)?.iso2 ?? (/^[A-Za-z]{2}$/.test(String(address.country ?? '')) ? String(address.country).toUpperCase() : null);
  const gstStateCode = country === 'IN' ? resolveRegion('IN', address.stateCode || address.state)?.gstStateCode ?? null : null;
  return taxRegistrationProblems(regs, { country, gstStateCode });
}

/** For the audit trail: what changed, without account numbers. */
function auditShape(e: Record<string, unknown> | null | undefined) {
  if (!e) return null;
  const { bankAccounts, ...rest } = e as { bankAccounts?: Array<Record<string, unknown>> } & Record<string, unknown>;
  return { ...rest, bankAccounts: (bankAccounts ?? []).map(({ accountNumberEnc: _n, accountNumber: _m, ...b }) => b) };
}

export async function createLegalEntity(orgId: string, input: Record<string, unknown>, userId: string) {
  await ensureDefaultEntity(orgId, userId);
  const set = clean({ ...input, name: input.name ?? '' });
  const created = await LegalEntity.create({ taskflowOrganizationId: oid(orgId), ...set, isDefault: false, createdBy: mongoose.Types.ObjectId.isValid(userId) ? oid(userId) : undefined });
  if (input.isDefault) await makeDefault(orgId, String(created._id));
  logAudit({ userId, action: 'core.entity.create', resourceType: 'legal_entity', resourceId: String(created._id), meta: { workspaceId: orgId, after: auditShape(set) } });
  return getLegalEntity(orgId, String(created._id));
}

export async function updateLegalEntity(orgId: string, id: string, input: Record<string, unknown>, userId: string) {
  const existing = mongoose.Types.ObjectId.isValid(id) ? ((await LegalEntity.findOne({ _id: id, taskflowOrganizationId: oid(orgId) }).lean()) as EntityRow | null) : null;
  if (!existing) throw new ApiError(404, 'Legal entity not found');
  const set = clean(input, existing);
  if (input.archived !== undefined) {
    if (input.archived && existing.isDefault) throw new ApiError(400, 'Make another entity the default before archiving this one');
    set.archived = Boolean(input.archived);
  }
  if (Object.keys(set).length) await LegalEntity.updateOne({ _id: existing._id }, { $set: set });
  if (input.isDefault === true && !existing.isDefault) await makeDefault(orgId, id);
  logAudit({ userId, action: 'core.entity.update', resourceType: 'legal_entity', resourceId: id, meta: { workspaceId: orgId, changed: Object.keys(set).concat(input.isDefault === true ? ['isDefault'] : []), before: auditShape(existing as never), after: auditShape(set) } });
  return getLegalEntity(orgId, id);
}

async function makeDefault(orgId: string, id: string) {
  await LegalEntity.updateMany({ taskflowOrganizationId: oid(orgId), isDefault: true, _id: { $ne: oid(id) } }, { $set: { isDefault: false } });
  await LegalEntity.updateOne({ _id: oid(id), taskflowOrganizationId: oid(orgId) }, { $set: { isDefault: true, archived: false } });
}

/** What's missing for documents (AUT-195): the setup check lists these per entity. */
export function missingDetails(e: Pick<ILegalEntity, 'legalName' | 'address' | 'taxRegistrations' | 'bankAccounts'>): string[] {
  const out: string[] = [];
  if (!e.legalName?.trim()) out.push('legal name');
  if (!e.address?.line1 || !e.address?.city || !e.address?.postalCode || !e.address?.country) out.push('full address');
  if (!(e.taxRegistrations ?? []).length) out.push('tax registration');
  if (!(e.bankAccounts ?? []).length) out.push('bank account');
  return out;
}

/** Set the entity a project's or a customer account's new documents default to (AUT-195). */
export async function assignLegalEntity(orgId: string, entityId: string, input: Record<string, unknown>, userId: string) {
  const entity = await getLegalEntity(orgId, entityId);
  const kind = String(input.kind ?? '');
  const targetId = String(input.id ?? '');
  const model = kind === 'project' ? 'Project' : kind === 'account' ? 'CrmAccount' : null;
  if (!model) throw new ApiError(400, 'kind must be project or account');
  if (!mongoose.Types.ObjectId.isValid(targetId)) throw new ApiError(400, 'id is not valid');
  const res = await mongoose.model(model).updateOne({ _id: targetId, taskflowOrganizationId: oid(orgId) }, { $set: { legalEntityId: oid(entity._id) } });
  if (!res.matchedCount) throw new ApiError(404, `${kind === 'project' ? 'Project' : 'Account'} not found`);
  logAudit({ userId, action: 'core.entity.assign', resourceType: 'legal_entity', resourceId: entity._id, meta: { workspaceId: orgId, kind, id: targetId } });
  return { kind, id: targetId, legalEntityId: entity._id };
}
