/**
 * AUT-248: where the browser reaches the API and the live-update socket, in one place. VITE_API_URL and VITE_WS_URL
 * set them at build time. Without them, a development build talks to the local API server and a production build
 * to the address the app itself is served from (/api), never to localhost.
 */
const DEV_API_ORIGIN = 'http://localhost:5000';

const viteEnv = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env ?? {};
const isDev = Boolean(viteEnv.DEV);

/** The API base, ending in /api; may be relative (/api) when the app and the API share an address. */
export const API_BASE: string = (viteEnv.VITE_API_URL as string | undefined) || (isDev ? `${DEV_API_ORIGIN}/api` : '/api');

/** The API server's address without /api, for links to uploads and sign-in starts. Empty means this same address. */
export const API_ORIGIN: string = API_BASE.replace(/\/api\/?$/, '');

/** The live-update socket's address. */
export const WS_URL: string =
  (viteEnv.VITE_WS_URL as string | undefined) || (isDev ? DEV_API_ORIGIN : typeof window !== 'undefined' ? window.location.origin : '');

/** A path on the API server as a full link: `${API_ORIGIN}/api/...`, or the same address when the origin is empty. */
export const apiOriginLink = (path: string) => `${API_ORIGIN}${path.startsWith('/') ? path : `/${path}`}`;
