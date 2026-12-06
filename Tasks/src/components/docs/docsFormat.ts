import { useEffect, useState } from 'react';
import { docsApi, type DocIssueRef, type DocPersonRef, type DocProjectRef, type DocSpaceRole, type DocTreeNode } from '../../lib/docsApi';

export const SPACE_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#14b8a6', '#64748b'];

export const ROLE_LABEL: Record<DocSpaceRole, string> = { admin: 'Admin', editor: 'Can edit', viewer: 'Can view' };

export function spaceColor(color?: string) {
  return color || 'var(--accent)';
}

/**
 * Page layout shared by the reader and the editor, so text stays in the same place when switching modes.
 * Pages fill the reading pane (outline rail on wide screens); `narrow` pages use a ~820px reading column.
 */
export function docLayout(narrow: boolean) {
  return {
    shell: `mx-auto w-full px-4 pb-24 sm:px-6 lg:px-10 ${narrow ? 'max-w-[1140px]' : 'max-w-none'}`,
    grid: 'grid gap-10 xl:grid-cols-[minmax(0,1fr)_220px]',
    column: `mx-auto w-full min-w-0 ${narrow ? 'max-w-[820px]' : 'max-w-none'}`,
    rail: 'hidden xl:block',
  };
}

export function pagePath(spaceKey: string | undefined, pageId: string, edit = false) {
  return `/docs/${spaceKey ?? '_'}/pages/${pageId}${edit ? '?edit=1' : ''}`;
}

export interface TreeItem extends DocTreeNode {
  children: TreeItem[];
}

/** Nests the flat page list; pages whose parent is hidden (another user's draft) go to the top level. */
export function buildTree(nodes: DocTreeNode[]): TreeItem[] {
  const byId = new Map<string, TreeItem>(nodes.map((n) => [n.id, { ...n, children: [] }]));
  const roots: TreeItem[] = [];
  for (const item of byId.values()) {
    const parent = item.parentId ? byId.get(item.parentId) : undefined;
    (parent ? parent.children : roots).push(item);
  }
  const sort = (list: TreeItem[]) => {
    list.sort((a, b) => a.position - b.position || a.title.localeCompare(b.title));
    list.forEach((c) => sort(c.children));
  };
  sort(roots);
  return roots;
}

/** Ids of a page and every page above it, for expanding the tree to the open page. */
export function ancestorIds(nodes: DocTreeNode[], id: string | undefined): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: string[] = [];
  let cur = id ? byId.get(id) : undefined;
  while (cur?.parentId && !out.includes(cur.parentId)) {
    out.push(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  return out;
}

export interface OutlineItem {
  id: string;
  text: string;
  level: number;
}

export const KEY_RE = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g;

/**
 * Prepares stored page HTML for reading: gives headings anchors for the outline and turns
 * known issue keys into links to the issue.
 */
export function preparePageHtml(html: string, issues: DocIssueRef[]): { html: string; outline: OutlineItem[] } {
  if (!html?.trim() || typeof DOMParser === 'undefined') return { html, outline: [] };
  const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, 'text/html');
  const root = doc.getElementById('root');
  if (!root) return { html, outline: [] };
  const outline: OutlineItem[] = [];
  const used = new Set<string>();
  root.querySelectorAll('h1, h2, h3').forEach((h) => {
    const text = h.textContent?.trim() ?? '';
    if (!text) return;
    let id = `h-${text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'section'}`;
    for (let n = 2; used.has(id); n++) id = `${id.replace(/-\d+$/, '')}-${n}`;
    used.add(id);
    h.id = id;
    outline.push({ id, text, level: Number(h.tagName[1]) });
  });
  const byKey = new Map(issues.filter((i) => i.key && i.projectId).map((i) => [i.key!, i]));
  if (byKey.size) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const targets: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node.parentElement?.closest('a, code, pre') ?? null) === null && KEY_RE.test(node.nodeValue ?? '')) targets.push(node as Text);
      KEY_RE.lastIndex = 0;
    }
    for (const text of targets) {
      const value = text.nodeValue ?? '';
      const frag = doc.createDocumentFragment();
      let last = 0;
      for (const m of value.matchAll(KEY_RE)) {
        const issue = byKey.get(m[1]);
        if (!issue) continue;
        frag.append(value.slice(last, m.index));
        const a = doc.createElement('a');
        a.href = `/projects/${issue.projectId}/issues/${encodeURIComponent(m[1])}`;
        a.textContent = m[1];
        a.title = issue.hidden ? m[1] : `${m[1]} · ${issue.title ?? ''}${issue.status ? ` (${issue.status})` : ''}`;
        a.className = 'doc-issue-key';
        frag.append(a);
        last = (m.index ?? 0) + m[0].length;
      }
      if (last === 0) continue;
      frag.append(value.slice(last));
      text.replaceWith(frag);
    }
  }
  return { html: root.innerHTML, outline };
}

export let optionsCache: Promise<{ people: DocPersonRef[]; projects: DocProjectRef[] }> | null = null;

export let optionsToken = '';

/** People and projects for the docs pickers, fetched once per session token. */
export function useDocsOptions(token: string | null | undefined) {
  const [options, setOptions] = useState<{ people: DocPersonRef[]; projects: DocProjectRef[] }>({ people: [], projects: [] });
  useEffect(() => {
    if (!token) return;
    if (!optionsCache || optionsToken !== token) {
      optionsToken = token;
      optionsCache = docsApi.options(token).then((r) => (r.success && r.data ? r.data : { people: [], projects: [] }));
    }
    let live = true;
    optionsCache.then((o) => live && setOptions(o));
    return () => {
      live = false;
    };
  }, [token]);
  return options;
}

export function useDocsMe(token: string | null | undefined) {
  const [me, setMe] = useState({ canCreateSpace: false, isDocsAdmin: false });
  useEffect(() => {
    if (!token) return;
    docsApi.me(token).then((r) => r.success && r.data && setMe(r.data));
  }, [token]);
  return me;
}

export function errorText(res: { message?: string } | undefined, fallback = 'Something went wrong') {
  return res?.message || fallback;
}
