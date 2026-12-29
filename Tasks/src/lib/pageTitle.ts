import { useEffect, useSyncExternalStore } from 'react';

/**
 * Browser tab titles (AUT-276): the most specific part first, then the workspace name, e.g.
 * "AUT-111 Shared AI layer · INFAZAIT", "Boards · Autrium · INFAZAIT", "Projects · INFAZAIT".
 *
 * Two slots: the layout names the page from its navigation (section · project or module), and a page can
 * name itself more precisely (an issue or a doc page), which wins while that page is open.
 */
type Slot = 'layout' | 'page';
const slots: Record<Slot, string | null> = { layout: null, page: null };
const listeners = new Set<() => void>();
let snapshot = '';

function emit() {
  snapshot = `${slots.page ?? ''}\u0000${slots.layout ?? ''}`;
  listeners.forEach((l) => l());
}

function set(slot: Slot, value: string | null) {
  if (slots[slot] === value) return;
  slots[slot] = value;
  emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** The specific part of the title (page override first, else the layout's), or null when nothing named it. */
export function currentPageTitle(): string | null {
  return slots.page ?? slots.layout;
}

/** Re-renders when a page or layout title changes. */
export function usePageTitleValue(): string | null {
  useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  return currentPageTitle();
}

/** Join title parts, skipping empty ones, with " · ". */
export function joinTitle(...parts: Array<string | null | undefined | false>): string {
  return parts
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .join(' · ');
}

/** A page names itself while it is open (an issue's key and title, a doc page's title). Null leaves the layout's. */
export function usePageTitle(title: string | null | undefined) {
  useEffect(() => {
    set('page', title?.trim() || null);
  }, [title]);
  useEffect(() => () => set('page', null), []);
}

/** The layout's name for the page, from its navigation. */
export function useLayoutTitle(title: string | null | undefined) {
  useEffect(() => {
    set('layout', title?.trim() || null);
  }, [title]);
  useEffect(() => () => set('layout', null), []);
}

/** "estimate-approvals" → "Estimate approvals": a readable name for a path segment no navigation item names. */
export function humanizeSegment(segment: string): string {
  const s = decodeURIComponent(segment).replace(/[-_]+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/**
 * The navigation item that names this path: the longest `to` that is the path or a parent of it.
 * Falls back to the first path segment, so every signed-in route has some name.
 */
export function titleFromNav(pathname: string, items: Array<{ to: string; label: string }>): string | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  let best: { to: string; label: string } | null = null;
  for (const item of items) {
    const to = item.to.replace(/\/+$/, '') || '/';
    if (to === '/' ? path === '/' : path === to || path.startsWith(`${to}/`)) {
      if (!best || to.length > best.to.length) best = { to, label: item.label };
    }
  }
  if (best) return best.label;
  const first = path.split('/').filter(Boolean)[0];
  return first ? humanizeSegment(first) : null;
}

/** A long record title cut at a word near `max` characters, with an ellipsis, so the tab still shows what follows. */
export function shortTitle(title: string | null | undefined, max = 60): string {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}
