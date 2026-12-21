import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { aiApi, coreApi, type AiActivityPage } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { GhostButton, Modal, Select, StatusPill } from '../moduleKit';
import { PersonSelect } from '../people';
import { heldBack } from './aiStatus';

const OUTCOME = { accepted: ['Accepted', 'green'], edited: ['Edited', 'blue'], dismissed: ['Dismissed', 'slate'] } as const;

export function AiActivityLog() {
  const { token } = useAuth();
  const [filter, setFilter] = useState({ feature: '', userId: '', outcome: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AiActivityPage | null>(null);
  const [lists, setLists] = useState<{ features: Array<{ key: string; label: string }>; people: Array<{ id: string; name: string }> }>({ features: [], people: [] });
  const [error, setError] = useState('');
  const [body, setBody] = useState<{ prompt: string; reply: string } | null>(null);
  useLoad(token ? 'ai-activity-lists' : null, async (active) => {
    const [settings, people] = await Promise.all([aiApi.settings(token!), coreApi.people(token!)]);
    if (active()) setLists({ features: settings.data?.features ?? [], people: (people.data ?? []).map((p) => ({ id: p._id, name: p.name })) });
  });
  useLoad(token ? `ai-activity-${JSON.stringify(filter)}-${page}` : null, async (active) => {
    const r = await aiApi.activity({ ...filter, page: String(page) }, token!);
    if (!active()) return;
    if (r.data) setData(r.data);
    setError(r.success ? '' : (r.message ?? 'Could not load the activity'));
  });
  const choose = (patch: Partial<typeof filter>) => {
    setFilter({ ...filter, ...patch });
    setPage(1);
  };
  const read = async (id: string) => {
    const r = await aiApi.activityBody(id, token!);
    if (r.success && r.data) setBody(r.data);
    else setError(r.message ?? 'Could not open the text');
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Select aria-label="Feature" value={filter.feature} onChange={(e) => choose({ feature: e.target.value })} className="!w-52">
          <option value="">All features</option>
          {lists.features.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
        </Select>
        <div className="w-60"><PersonSelect people={lists.people} value={filter.userId} onChange={(id) => choose({ userId: id })} clearValue="" placeholder="Everyone" aria-label="Person" /></div>
        <Select aria-label="What happened to it" value={filter.outcome} onChange={(e) => choose({ outcome: e.target.value })} className="!w-44">
          <option value="">Any outcome</option>
          {Object.entries(OUTCOME).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
          <option value="none">No answer yet</option>
        </Select>
        {data && <span className="text-sm text-[color:var(--text-muted)]">{data.total.toLocaleString('en')} uses</span>}
      </div>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {data && (
        <div className="overflow-x-auto rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-[color:var(--text-muted)]">
              <tr>{['When', 'Person', 'Feature', 'Record', 'Model', 'Tokens', 'Held back', 'Outcome', ''].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody>
              {data.rows.length === 0 && <tr><td colSpan={9} className="px-3 py-6 text-[color:var(--text-muted)]">AI has not been used here yet.</td></tr>}
              {data.rows.map((r) => {
                const [label, tone] = r.status === 'failed' ? (['Failed', 'red'] as const) : r.outcome ? OUTCOME[r.outcome] : (['No answer yet', 'slate'] as const);
                return (
                  <tr key={r.id} className="border-t border-[color:var(--border-subtle)] align-top">
                    <td className="whitespace-nowrap px-3 py-2">{new Date(r.at).toLocaleString()}</td>
                    <td className="px-3 py-2">{r.person}</td>
                    <td className="px-3 py-2">{r.feature}</td>
                    <td className="px-3 py-2">{r.records.length ? r.records.map((x, i) => (x.link ? <Link key={i} to={x.link} className="block text-[color:var(--accent)] hover:underline">{x.title}</Link> : <span key={i} className="block text-[color:var(--text-muted)]">{x.type} you can't open</span>)) : '—'}</td>
                    <td className="px-3 py-2">{r.model}<span className="block text-xs text-[color:var(--text-muted)]">{r.provider}{r.ownKey ? ', own key' : ''}</span></td>
                    <td className="px-3 py-2 tabular-nums">{(r.tokensIn + r.tokensOut).toLocaleString('en')}</td>
                    <td className="px-3 py-2">{heldBack(r.masked) || '—'}</td>
                    <td className="px-3 py-2"><StatusPill label={label} tone={tone} />{r.error && <span className="block text-xs text-[color:var(--text-muted)]">{r.error}</span>}</td>
                    <td className="px-3 py-2">{r.hasBody && <GhostButton onClick={() => void read(r.id)}>Read</GhostButton>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && data.pages > 1 && (
        <div className="flex items-center gap-3 text-sm">
          <GhostButton disabled={page <= 1} onClick={() => setPage(page - 1)}>Newer</GhostButton>
          <span>Page {data.page} of {data.pages}</span>
          <GhostButton disabled={page >= data.pages} onClick={() => setPage(page + 1)}>Older</GhostButton>
        </div>
      )}
      {body && (
        <Modal wide title="Text sent and received" onClose={() => setBody(null)}>
          <p className="text-xs text-[color:var(--text-muted)]">As the provider saw it. Opening this was recorded in the audit log.</p>
          <h3 className="text-sm font-semibold">Sent</h3>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-[color:var(--bg-page)] p-3 text-xs">{body.prompt}</pre>
          <h3 className="text-sm font-semibold">Received</h3>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-[color:var(--bg-page)] p-3 text-xs">{body.reply}</pre>
        </Modal>
      )}
    </div>
  );
}
