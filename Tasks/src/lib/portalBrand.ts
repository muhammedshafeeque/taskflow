import { portalApi } from './api';

/**
 * AUT-247: the company a portal customer deals with: its name, logo and colour, loaded once after the portal
 * sign-in. Until it loads, or for a company that set none, "your support team" stands in for the name.
 */
export type PortalBrand = { name: string; logoUrl?: string; color?: string; supportEmail?: string; requestTypes?: Array<{ key: string; label: string; active: boolean }> };

let brand: PortalBrand | null = null;
const listeners = new Set<() => void>();

export function setPortalBrand(next: PortalBrand | null) {
  brand = next;
  listeners.forEach((f) => f());
}
export const portalBrand = () => brand;
/** The company's name, for sentences such as "Pending Acme approval". */
export const portalBrandName = () => brand?.name || 'your support team';
/** The company's portal request types (AUT-246), every one for filters; the standard five until loaded. */
export const portalRequestTypes = () =>
  brand?.requestTypes?.length ? brand.requestTypes : ['bug', 'feature', 'suggestion', 'concern', 'other'].map((key) => ({ key, label: key.charAt(0).toUpperCase() + key.slice(1), active: true }));
export function onPortalBrandChange(f: () => void) {
  listeners.add(f);
  return () => {
    listeners.delete(f);
  };
}

/** Load the brand for a signed-in portal user; keeps the last one on failure. */
export async function loadPortalBrand(token: string) {
  const r = await portalApi.brand(token).catch(() => null);
  if (r?.success && r.data) setPortalBrand(r.data);
}
