import { useEffect } from 'react';
import { useAuth } from '../contexts/useAuth';
import { APP_NAME } from '../brand';
import { API_ORIGIN } from '../config';
import { joinTitle, usePageTitleValue } from '../lib/pageTitle';


/** Resolve uploaded asset path to a browser URL. */
export function resolveMediaUrl(url?: string | null): string | null {
  if (!url?.trim()) return null;
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) return url;
  const base = API_ORIGIN;
  return `${base}${url.startsWith('/') ? url : `/${url}`}`;
}

/**
 * Workspace / company display name for the signed-in shell.
 * Prefer active organization name (kept in sync with Core company name); fall back to product brand.
 */
export function useAppDisplayName(): string {
  const { user } = useAuth();
  if (user?.userType === 'taskflow') {
    const activeId = user.activeOrganizationId;
    const org = user.organizations?.find((o) => o.id === activeId);
    const name = org?.name?.trim();
    if (name) return name;
  }
  return APP_NAME;
}

/** Active workspace company logo (from org summary / Core company sync). */
export function useAppLogoUrl(): string | null {
  const { user } = useAuth();
  if (user?.userType !== 'taskflow') return null;
  const activeId = user.activeOrganizationId;
  const org = user.organizations?.find((o) => o.id === activeId);
  return resolveMediaUrl(org?.logoUrl);
}

/**
 * The browser tab title (AUT-276): what the page is, most specific first, then the workspace/company name,
 * e.g. "Boards · Autrium · INFAZAIT". A page that names nothing keeps "INFAZAIT — Work hub".
 */
export function AppDisplayTitle({ suffix = 'Work hub' }: { suffix?: string }) {
  const name = useAppDisplayName();
  const page = usePageTitleValue();
  useEffect(() => {
    document.title = page ? joinTitle(page, name) : `${name} — ${suffix}`;
  }, [name, suffix, page]);
  return null;
}
