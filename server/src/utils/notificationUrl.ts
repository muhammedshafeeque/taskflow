export function toAppRelativeUrl(url?: string): string {
  if (!url) return '';
  const value = String(url).trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      return `${parsed.pathname || '/'}${parsed.search || ''}${parsed.hash || ''}`;
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * A link for a message that is read outside the app (email, SMS, WhatsApp, Slack and the like), as a full address
 * (AUT-400). A path of the app gets APP_URL in front; a full address or any other value is kept as it is.
 */
export function toAbsoluteAppUrl(url: string | undefined, appBase: (path: string) => string): string | undefined {
  if (!url) return url;
  const value = String(url).trim();
  if (!value.startsWith('/') || value.startsWith('//')) return value;
  return appBase(value);
}
