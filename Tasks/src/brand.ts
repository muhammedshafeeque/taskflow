/**
 * User-facing product brand. Internal IDs may still use `taskflow` for compatibility. The server's PRODUCT_NAME
 * setting renames it (AUT-247): main.tsx loads it before the first render, and this is only the default.
 */
export let APP_NAME = 'Atrium';
/** Set the product's name from the server's public settings. */
export function setProductName(name: string | null | undefined) {
  const n = (name ?? '').trim();
  if (n) APP_NAME = n;
}
export const APP_MARK = 'AT';
export const APP_TAGLINE = 'Projects · CRM · HRMS · Billing · Assets · Service';

/** Public brand asset paths (see `public/brand/`). */
export const APP_BRAND = {
  mark: '/brand/atrium-mark.png',
  markSvg: '/brand/atrium-mark.svg',
  icon: '/brand/atrium-app-icon.png',
  lockup: '/brand/atrium-lockup.png',
  wordmark: '/brand/atrium-wordmark.png',
  favicon: '/favicon.svg',
} as const;
