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

  const create = async () => {
    if (!token || !title.trim() || !body.trim()) return;
    await serviceApi.createKb({ title: title.trim(), body, published: true }, token);
    setTitle('');
    setBody('');
    load();
  };

  return (
    <div className="p-6 max-w-4xl mx-auto">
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
      <div className="mb-6 rounded-xl border border-[color:var(--border-subtle)] p-4">
        <h2 className="text-sm font-medium mb-2">New article</h2>
        <input
          className="w-full mb-2 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm"
          placeholder="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <textarea
          className="w-full mb-2 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-sm min-h-[100px]"
          placeholder="Body (markdown or HTML)"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <button type="button" onClick={create} className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm">
          Publish
        </button>
      </div>
      <div className="space-y-3">
        {articles.map((a) => (
          <article key={a._id} className="rounded-xl border border-[color:var(--border-subtle)] p-4">
            <h3 className="font-medium">{a.title}</h3>
            <p className="text-xs text-[color:var(--text-muted)] mb-2">
              {a.category} · {a.published ? 'Published' : 'Draft'}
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
          </article>
        ))}
      </div>
    </div>
  );
}
