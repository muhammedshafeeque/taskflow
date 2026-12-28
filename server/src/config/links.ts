import { env } from './env';

/**
 * AUT-248: links built in one place. appLink is a page of the web app (emails, invitations, redirects); apiLink is an
 * API address other systems call (webhooks, sign-in callbacks). Both come from env.ts, never from process.env.
 */
const join = (base: string, path = '') => `${base.replace(/\/+$/, '')}${path ? (path.startsWith('/') ? path : `/${path}`) : ''}`;

export const appLink = (path = '') => join(env.appUrl, path);
export const apiLink = (path = '') => join(env.apiPublicUrl, path);
