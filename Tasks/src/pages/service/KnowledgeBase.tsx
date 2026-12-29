import { useEffect, useState } from 'react';
import DOMPurify from 'dompurify';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { autopilotApi, serviceApi, type ArticleDraft, type KbArticle } from '../../lib/api';
import { ArticleDraftCard } from '../../components/service/ArticleDraftCard';
import { useLoad } from '../../lib/useLoad';
import { canAny } from '../../utils/moduleAccess';

export default function KnowledgeBase() {
  const { token, user } = useAuth();
  const [drafts, setDrafts] = useState<ArticleDraft[]>([]);
  const { reload: reloadDrafts } = useLoad(token && canAny(user, 'taskflow.service.kb.create') ? token : null, async (active) => {
    const r = await autopilotApi.drafts(token!);
    if (active() && r.success) setDrafts(r.data ?? []);
  });
  const [articles, setArticles] = useState<KbArticle[]>([]);
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState(() => searchParams.get('q') ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState('');
  // Editing and publishing an article (AUT-283).
  const canCreate = canAny(user, 'taskflow.service.kb.create');
  const canUpdate = canAny(user, 'taskflow.service.kb.update');
  const [editing, setEditing] = useState<{ id: string; title: string; category: string; body: string } | null>(null);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');

  const load = () => {
    if (!token) return;
    if (search.trim()) {
      serviceApi.searchKb(search, token).then((res) => {
        if (res.success && res.data) setArticles(res.data as KbArticle[]);
      });
    } else {
      serviceApi.listKb(token).then((res) => {
        if (res.success && res.data) setArticles(res.data as KbArticle[]);
      });
    }
  };

  useEffect(() => {
    load();
  }, [token, search]);

  const create = async (published: boolean) => {
    if (!token || !title.trim() || !body.trim()) return;
    setError('');
    const r = await serviceApi.createKb({ title: title.trim(), body, category: category.trim() || undefined, published }, token);
    if (!r.success) return setError(r.message ?? 'Could not save the article');
    setTitle('');
    setBody('');
    setCategory('');
    load();
  };

  const update = async (id: string, data: Partial<KbArticle>) => {
    if (!token) return;
    setBusyId(id);
    setError('');
    const r = await serviceApi.updateKb(id, data, token);
    setBusyId('');
    if (!r.success) return setError(r.message ?? 'Could not save the article');
    setEditing(null);
    load();
  };

  const saveEdit = () => {
    if (!editing || !editing.title.trim() || !editing.body.trim()) return;
    void update(editing.id, { title: editing.title.trim(), category: editing.category.trim() || 'general', body: editing.body });
  };

  return (
    <div className="p-6 w-full">
      <h1 className="text-xl font-semibold mb-4">Knowledge Base</h1>
      <input
        className="w-full mb-3 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
        placeholder="Search articles…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      {token && drafts.length > 0 && (
        <div className="mb-6 space-y-3">
          <h2 className="text-sm font-medium">From resolved tickets, waiting for you ({drafts.length})</h2>
          {drafts.map((d) => <ArticleDraftCard key={d.id} draft={d} token={token} showTicket onDone={() => { reloadDrafts(); load(); }} />)}
        </div>
      )}
      {error && <p role="alert" className="mb-3 text-sm text-rose-500">{error}</p>}
      {canCreate && (
      <div className="mb-6 rounded-xl border border-[color:var(--border-subtle)] p-4">
        <h2 className="text-sm font-medium mb-2">New article</h2>
        <input
          className="w-full mb-2 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
          placeholder="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <input
          className="w-full mb-2 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
          placeholder="Category (general if left empty)"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        />
        <textarea
          className="w-full mb-2 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm min-h-[100px]"
          placeholder="Body (markdown or HTML)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <div className="flex gap-2">
          <button type="button" onClick={() => void create(true)} className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm">
            Publish
          </button>
          <button type="button" onClick={() => void create(false)} className="px-4 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm">
            Save as draft
          </button>
        </div>
      </div>
      )}
      <div className="space-y-3">
        {articles.map((a) => (
          <article key={a._id} className="rounded-xl border border-[color:var(--border-subtle)] p-4">
            {editing?.id === a._id ? (
              <div className="space-y-2">
                <input
                  className="w-full rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
                  aria-label="Title"
                  value={editing.title}
                  onChange={(e) => setEditing({ ...editing, title: e.target.value })}
                />
                <input
                  className="w-full rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
                  aria-label="Category"
                  value={editing.category}
                  onChange={(e) => setEditing({ ...editing, category: e.target.value })}
                />
                <textarea
                  className="w-full rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm min-h-[140px]"
                  aria-label="Body"
                  value={editing.body}
                  onChange={(e) => setEditing({ ...editing, body: e.target.value })}
                />
                <div className="flex gap-2">
                  <button type="button" disabled={busyId === a._id} onClick={saveEdit} className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-sm disabled:opacity-50">
                    Save
                  </button>
                  <button type="button" onClick={() => setEditing(null)} className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] text-sm">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
            <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="font-medium">{a.title}</h3>
              {canUpdate && (
                <div className="flex gap-1.5">
                  <button type="button" onClick={() => setEditing({ id: a._id, title: a.title, category: a.category, body: a.body })} className="px-2.5 py-1 rounded-md border border-[color:var(--border-subtle)] text-xs">
                    Edit
                  </button>
                  <button type="button" disabled={busyId === a._id} onClick={() => void update(a._id, { published: !a.published })} className="px-2.5 py-1 rounded-md border border-[color:var(--border-subtle)] text-xs disabled:opacity-50">
                    {a.published ? 'Unpublish' : 'Publish'}
                  </button>
                </div>
              )}
            </div>
            <p className="text-xs text-[color:var(--text-muted)] mb-2">
              {a.category} · {a.published ? 'Published' : 'Draft, not shown to customers'}
            </p>
            <div
              className="text-sm prose prose-invert max-w-none"
              dangerouslySetInnerHTML={{
                __html: DOMPurify.sanitize(a.body, {
                  USE_PROFILES: { html: true },
                  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form'],
                  FORBID_ATTR: ['onerror', 'onload', 'onclick'],
                }),
              }}
            />
            </>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
