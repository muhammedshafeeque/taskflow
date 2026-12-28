/**
 * AUT-247: a workspace's company brand, what its customers see in emails, the portal and documents: its name, logo,
 * accent colour, email footer and support address. The product's own name (config/brand.ts) is for staff and the
 * installation; a workspace that set nothing gets the product's colour and its company name, else the product's name.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import { PRODUCT_COLOR, PRODUCT_NAME } from '../../config/brand';
import { CoreCompanySettings } from './models/coreCompanySettings.model';

export type Brand = { name: string; logoUrl?: string; color: string; footer?: string; supportEmail?: string };

export const PRODUCT_BRAND: Brand = { name: PRODUCT_NAME, color: PRODUCT_COLOR };

/** Relative luminance of a #rrggbb colour (WCAG 2). */
function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}
/** Contrast of white text on the colour: buttons in emails are white on the accent colour. */
export const contrastWithWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

/** A #rrggbb colour that white button text can be read on (at least 4.5:1); refused otherwise. */
export function checkBrandColor(raw: string): string {
  const v = raw.trim().toLowerCase();
  const hex = /^#[0-9a-f]{3}$/.test(v) ? `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}` : v;
  if (!/^#[0-9a-f]{6}$/.test(hex)) throw new ApiError(400, 'The brand colour must be a hex colour such as #4f46e5');
  const ratio = contrastWithWhite(hex);
  if (ratio < 4.5) throw new ApiError(400, `White text on ${hex} is hard to read (contrast ${ratio.toFixed(1)}:1, at least 4.5:1 is needed). Choose a darker colour`);
  return hex;
}

/** An absolute address for a logo stored as a path, so it shows in an email. */
function absolute(url?: string): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) return url;
  const base = (env as { apiPublicUrl?: string; appUrl?: string }).apiPublicUrl || (env as { appUrl?: string }).appUrl || '';
  return base ? `${base.replace(/\/+$/, '')}${url.startsWith('/') ? '' : '/'}${url}` : undefined;
}

/** The company brand of a workspace. */
export async function brandOf(orgId: unknown): Promise<Brand> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return PRODUCT_BRAND;
  const c = (await CoreCompanySettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(String(orgId)) })
    .select('companyName logoUrl brandColor emailFooter supportEmail')
    .lean()) as { companyName?: string; logoUrl?: string; brandColor?: string; emailFooter?: string; supportEmail?: string } | null;
  if (!c) return PRODUCT_BRAND;
  return {
    name: c.companyName?.trim() || PRODUCT_NAME,
    color: c.brandColor || PRODUCT_COLOR,
    ...(absolute(c.logoUrl) ? { logoUrl: absolute(c.logoUrl) } : {}),
    ...(c.emailFooter ? { footer: c.emailFooter } : {}),
    ...(c.supportEmail ? { supportEmail: c.supportEmail } : {}),
  };
}

/** The brand of the workspace a customer portal organisation belongs to. */
export async function brandOfCustomerOrg(customerOrgId: unknown): Promise<Brand> {
  if (!customerOrgId || !mongoose.Types.ObjectId.isValid(String(customerOrgId))) return PRODUCT_BRAND;
  const org = (await mongoose.model('CustomerOrg').findById(customerOrgId).select('taskflowOrganizationId').lean()) as { taskflowOrganizationId?: unknown } | null;
  return brandOf(org?.taskflowOrganizationId);
}
