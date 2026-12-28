/**
 * AUT-247: the product's name, for the whole installation: the sign-in page, page titles, the assistant connection,
 * API messages and emails to staff. Set PRODUCT_NAME to rename it; each workspace's own name, logo and colour are its
 * company brand (core/brand.ts), used in what its customers see. Internal identifiers (taskflow.* permission codes,
 * userType "taskflow", the AtriumApi class) are not names people read and stay as they are.
 */
const clean = (v: string | undefined) => (v ?? '').trim();

export const PRODUCT_NAME = clean(process.env.PRODUCT_NAME) || 'Atrium';
/** The product's accent colour in emails, where a workspace set none. */
export const PRODUCT_COLOR = '#4f46e5';
