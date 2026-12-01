import { docsApi, type DocPage, type DocTreeNode } from '../../lib/docsApi';
import type { DocPdfPage } from '../../lib/docPdf';

/** Most pages one export will gather, so a huge space can't hang the browser. */
export const MAX_PDF_PAGES = 200;

function toPdfPage(p: DocPage, depth = 0): DocPdfPage {
  const when = new Date(p.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const who = p.updatedBy?.name ? ` by ${p.updatedBy.name}` : '';
  const trail = p.breadcrumbs.map((b) => b.title).join(' / ');
  const meta = [p.space?.name, trail, `Updated ${when}${who}`, p.status === 'draft' ? 'Draft' : ''].filter(Boolean).join(' · ');
  return { title: p.title, content: p.content, meta, depth };
}

/** Fetch pages in small parallel batches, keeping order and skipping any that fail (no access, deleted). */
async function fetchPages(items: Array<{ id: string; depth: number }>, token: string): Promise<DocPdfPage[]> {
  const out: Array<DocPdfPage | null> = new Array(items.length).fill(null);
  for (let i = 0; i < items.length; i += 6) {
    const batch = items.slice(i, i + 6);
    const res = await Promise.all(batch.map((it) => docsApi.getPage(it.id, token)));
    res.forEach((r, j) => {
      if (r.success && r.data) out[i + j] = toPdfPage(r.data, batch[j].depth);
    });
  }
  return out.filter((p): p is DocPdfPage => p !== null);
}

/** Order tree nodes depth-first by position, starting from `rootId` (or every top-level page). */
function walkTree(nodes: DocTreeNode[], rootId: string | null): Array<{ id: string; depth: number }> {
  const kids = new Map<string | null, DocTreeNode[]>();
  for (const n of nodes) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n]);
  for (const list of kids.values()) list.sort((a, b) => a.position - b.position);
  const out: Array<{ id: string; depth: number }> = [];
  const visit = (id: string, depth: number) => {
    if (out.length >= MAX_PDF_PAGES) return;
    out.push({ id, depth });
    for (const c of kids.get(id) ?? []) visit(c.id, depth + 1);
  };
  if (rootId) visit(rootId, 0);
  else for (const top of kids.get(null) ?? []) visit(top.id, 0);
  return out;
}

/** One page, or the page and every page below it (in tree order). */
export async function exportPagePdf(page: DocPage, token: string, withSubpages: boolean) {
  const { downloadDocsPdf } = await import('../../lib/docPdf');
  if (!withSubpages || !page.space) {
    return downloadDocsPdf([toPdfPage(page)], { fileName: page.title, title: page.title });
  }
  const tree = await docsApi.tree(page.space.key, token);
  const order = tree.success && tree.data ? walkTree(tree.data, page.id) : [{ id: page.id, depth: 0 }];
  const pages = await fetchPages(order, token);
  return downloadDocsPdf(pages, { fileName: `${page.title} (with sub-pages)`, title: page.title });
}

/** Every page of a space the viewer can open, in tree order. */
export async function exportSpacePdf(space: { key: string; name: string }, token: string) {
  const { downloadDocsPdf } = await import('../../lib/docPdf');
  const tree = await docsApi.tree(space.key, token);
  if (!tree.success || !tree.data) throw new Error(tree.message || 'Could not load the space');
  const pages = await fetchPages(walkTree(tree.data, null), token);
  if (!pages.length) throw new Error('This space has no pages you can open');
  return downloadDocsPdf(pages, { fileName: space.name, title: space.name });
}

/** A single page by id (lists that only hold page cards). */
export async function exportPageByIdPdf(id: string, token: string) {
  const r = await docsApi.getPage(id, token);
  if (!r.success || !r.data) throw new Error(r.message || 'Could not load the page');
  return exportPagePdf(r.data, token, false);
}
