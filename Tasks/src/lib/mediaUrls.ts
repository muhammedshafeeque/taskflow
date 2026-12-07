const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';

/** Absolute URL for stored media. Upload links come signed from the API, so <img>, <video> and plain links work as they are (AUT-82). */
export function resolveMediaUrl(url: string): string {
  const base = API_BASE.replace(/\/api\/?$/, '') || 'http://localhost:5000';
  if (!url) return url;
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/api/')) return `${base}${url}`;
  if (url.startsWith('/uploads/')) return `${base}/api${url}`;
  if (url.startsWith('/')) return `${base}${url}`;
  return url;
}
