/**
 * Free and throwaway email domains (AUT-273). The duplicate check doesn't treat two people at a free mailbox
 * provider as one company, and a lead whose address is throwaway is marked (never refused: a person decides).
 *
 * The lists ship with Autrium (reference-data/emailDomains.mjs). Each company can add domains to either list, or
 * allow a domain so it counts as a company's own (for example a provider that is also a customer's domain).
 * The short list the duplicate check used before is kept as a fallback in case the shipped file can't be read.
 */
import mongoose, { Schema } from 'mongoose';
import { gunzipSync } from 'zlib';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import file from '../core/referenceData/lists/emailDomains.json';

/** Before AUT-273, written in the duplicate check. */
const FALLBACK_FREE = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.co.uk', 'ymail.com', 'outlook.com',
  'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'zoho.com', 'zohomail.com', 'yandex.com', 'yandex.ru', 'gmx.com', 'gmx.net', 'mail.com',
  'rediffmail.com', 'qq.com', '163.com', 'tutanota.com', 'fastmail.com',
];

const data = file as unknown as { version: string; freeCount: number; disposableCount: number; free: string; disposable: string };
const unpack = (b64: string) => {
  try {
    return gunzipSync(Buffer.from(b64, 'base64')).toString('utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
let lists: { free: Set<string>; disposable: Set<string> } | null = null;
function shipped() {
  if (lists) return lists;
  const free = new Set(unpack(data.free));
  for (const d of FALLBACK_FREE) free.add(d);
  lists = { free, disposable: new Set(unpack(data.disposable)) };
  return lists;
}

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const cleanDomain = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/^@/, '').replace(/^www\./, '');

/** A company's own changes to the lists. */
const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    /** More free mailbox providers. */
    free: { type: [String], default: [] },
    /** More throwaway domains. */
    disposable: { type: [String], default: [] },
    /** Domains that are never free or throwaway for this company. */
    allowed: { type: [String], default: [] },
  },
  { timestamps: true }
);
export const CrmEmailDomainSettings = mongoose.model('CrmEmailDomainSettings', settingsSchema);

export type DomainRules = { free: Set<string>; disposable: Set<string>; allowed: Set<string> };
const EMPTY: DomainRules = { free: new Set(), disposable: new Set(), allowed: new Set() };

/** The company's changes, for the checks below. */
export async function domainRulesFor(orgId: unknown): Promise<DomainRules> {
  if (!orgId || !mongoose.isValidObjectId(String(orgId)) || mongoose.connection.readyState !== 1) return EMPTY;
  const s = await CrmEmailDomainSettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(String(orgId)) }).lean();
  if (!s) return EMPTY;
  return { free: new Set(s.free ?? []), disposable: new Set(s.disposable ?? []), allowed: new Set(s.allowed ?? []) };
}

const domainOfEmail = (email: unknown) => {
  const d = cleanDomain(String(email ?? '').split('@')[1]);
  return DOMAIN.test(d) ? d : undefined;
};

/** A domain that says nothing about the company: a free provider or a throwaway service. */
export function isFreeDomain(domain: string, rules: DomainRules = EMPTY): boolean {
  if (rules.allowed.has(domain)) return false;
  const l = shipped();
  return rules.free.has(domain) || rules.disposable.has(domain) || l.free.has(domain) || l.disposable.has(domain);
}

/** A throwaway (disposable) address domain. */
export function isDisposableDomain(domain: string, rules: DomainRules = EMPTY): boolean {
  if (rules.allowed.has(domain)) return false;
  return rules.disposable.has(domain) || shipped().disposable.has(domain);
}

/** Is the email at a throwaway domain? */
export function isDisposableEmail(email: unknown, rules: DomainRules = EMPTY): boolean {
  const d = domainOfEmail(email);
  return !!d && isDisposableDomain(d, rules);
}

export function emailDomainStats() {
  const l = shipped();
  return { version: data.version, free: l.free.size, disposable: l.disposable.size };
}

/** The company's changes, as CRM settings shows them. */
export async function getEmailDomainSettings(orgId: string) {
  const s = await CrmEmailDomainSettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(orgId) }).lean();
  return { free: s?.free ?? [], disposable: s?.disposable ?? [], allowed: s?.allowed ?? [], shipped: emailDomainStats() };
}

function cleanList(v: unknown, label: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 500) throw new ApiError(400, `Send ${label} as a list of up to 500 domains`);
  const out = new Set<string>();
  for (const raw of v) {
    const d = cleanDomain(raw);
    if (!d) continue;
    if (!DOMAIN.test(d)) throw new ApiError(400, `"${String(raw)}" is not a domain, like example.com`);
    out.add(d);
  }
  return [...out].sort();
}

export async function saveEmailDomainSettings(orgId: string, input: Record<string, unknown>, userId: string) {
  const free = cleanList(input.free, 'free providers');
  const disposable = cleanList(input.disposable, 'throwaway domains');
  const allowed = cleanList(input.allowed, 'allowed domains');
  const clash = allowed.find((d) => free.includes(d) || disposable.includes(d));
  if (clash) throw new ApiError(400, `${clash} is both allowed and listed: keep it in one place`);
  await CrmEmailDomainSettings.updateOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(orgId) }, { $set: { free, disposable, allowed } }, { upsert: true });
  logAudit({ userId, action: 'crm.settings.email_domains', resourceType: 'crm_settings', resourceId: orgId, meta: { workspaceId: orgId, free: free.length, disposable: disposable.length, allowed: allowed.length } });
  return getEmailDomainSettings(orgId);
}
