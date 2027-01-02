import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { useLoad } from '../../lib/useLoad';
import { bookmarksApi, type BookmarkItem, type BookmarkPin } from '../../lib/api';

/** Most default pins a workspace can have; the server checks it too (AUT-394). */
const LIMIT = 10;

const pinOf = (i: BookmarkItem): BookmarkPin | null => {
  const label = i.customLabel ? i.label : undefined;
  if (i.kind === 'screen') return { kind: 'screen', path: i.link, label };
  if (!i.recordType || !i.recordId) return null;
  return { kind: 'record', recordType: i.recordType, recordId: i.recordId, label };
};

const keyOf = (i: BookmarkItem) => (i.kind === 'screen' ? `s:${i.link}` : `r:${i.recordType}:${i.recordId}`);

/**
 * Default Quick access (AUT-394): a workspace admin picks up to ten screens and records from their own pins. Each
 * person who joins the workspace from then on gets a copy on their Home page, once, of the ones they may open.
 * After that their list is their own, so changing this list never changes anyone's pins.
 */
export default function WorkspaceDefaultPins() {
  const { user, token } = useAuth();
  const orgId = user?.activeOrganizationId;
  const mayBeAdmin =
    user?.role === 'admin' ||
    (user?.organizations ?? []).some((o) => o.id === orgId && o.role === 'org_admin') ||
    canAny(user, 'taskflow.workspace.manage');
  const [allowed, setAllowed] = useState(false);
  const [list, setList] = useState<BookmarkItem[]>([]);
  const [saved, setSaved] = useState<string>('');
  const [hiddenCount, setHiddenCount] = useState(0);
  const [mine, setMine] = useState<BookmarkItem[]>([]);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useLoad(token && orgId && mayBeAdmin ? `${token}:${orgId}` : null, async (active) => {
    if (!token) return;
    const [defaults, own] = await Promise.all([bookmarksApi.defaults(token), bookmarksApi.list(token)]);
    if (!active()) return;
    // Only workspace admins get an answer; everyone else sees nothing here.
    if (!defaults.success || !defaults.data) {
      setAllowed(false);
      return;
    }
    setAllowed(true);
    setList(defaults.data.items);
    setSaved(defaults.data.items.map(keyOf).join('|'));
    setHiddenCount(defaults.data.hiddenCount);
    setMine(own.success && own.data ? own.data.items : []);
  });

  if (!allowed) return null;

  const inList = new Set(list.map(keyOf));
  // Saved filters are personal, so they can't be handed to everyone.
  const choices = mine.filter((i) => i.recordType !== 'saved_filter' && !inList.has(keyOf(i)));
  const dirty = list.map(keyOf).join('|') !== saved;
  const full = list.length >= LIMIT;

  const move = (index: number, by: number) => {
    const next = [...list];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item);
    setList(next);
    setMessage(null);
  };
  const remove = (index: number) => {
    setList(list.filter((_, i) => i !== index));
    setMessage(null);
  };
  const add = () => {
    const item = choices.find((c) => c.id === pick);
    if (!item || full) return;
    setList([...list, item]);
    setPick('');
    setMessage(null);
  };

  const save = async () => {
    if (!token) return;
    setBusy(true);
    setMessage(null);
    const pins = list.map(pinOf).filter((p): p is BookmarkPin => p !== null);
    const r = await bookmarksApi.setDefaults(pins, token);
    setBusy(false);
    if (!r.success || !r.data) {
      setMessage({ ok: false, text: (r as { message?: string }).message ?? 'Could not save' });
      return;
    }
    setList(r.data.items);
    setSaved(r.data.items.map(keyOf).join('|'));
    setHiddenCount(r.data.hiddenCount);
    setMessage({ ok: true, text: 'Saved. People who join from now on get these pins.' });
  };

  return (
    <section aria-labelledby="ws-default-pins-h" className="rounded-lg border border-[color:var(--border-subtle)] p-4">
      <h2 id="ws-default-pins-h" className="text-sm font-semibold text-[color:var(--text-primary)]">Default Quick access</h2>
      <p className="mt-1 text-xs text-[color:var(--text-muted)]">
        People who join this workspace get these pins on their Home page, once, and only the ones they can open. After that the list is theirs to change, and editing it here doesn&rsquo;t change anyone&rsquo;s pins. Up to {LIMIT}.
      </p>
      {hiddenCount > 0 && (
        <p className="mt-1 text-xs text-[color:var(--text-muted)]">
          {hiddenCount === 1 ? '1 default pin is something you can’t open, so it isn’t shown. It stays unless you save.' : `${hiddenCount} default pins are things you can’t open, so they aren’t shown. They stay unless you save.`}
        </p>
      )}
      {list.length === 0 ? (
        <p className="mt-3 text-xs text-[color:var(--text-muted)]">No default pins yet. Pin a page or record yourself, then add it here.</p>
      ) : (
        <ol className="mt-3 space-y-1.5" aria-label="Default pins">
          {list.map((item, index) => (
            <li key={keyOf(item)} className="flex items-center gap-2 rounded-md border border-[color:var(--border-subtle)] px-2 py-1.5 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[color:var(--text-primary)]">{item.label}</span>
                {item.subtitle && <span className="block truncate text-xs text-[color:var(--text-muted)]">{item.subtitle}</span>}
              </span>
              <button type="button" onClick={() => move(index, -1)} disabled={index === 0} aria-label={`Move ${item.label} up`} className="rounded px-1.5 text-xs text-[color:var(--text-muted)] disabled:opacity-40">Up</button>
              <button type="button" onClick={() => move(index, 1)} disabled={index === list.length - 1} aria-label={`Move ${item.label} down`} className="rounded px-1.5 text-xs text-[color:var(--text-muted)] disabled:opacity-40">Down</button>
              <button type="button" onClick={() => remove(index)} aria-label={`Remove ${item.label}`} className="rounded px-1.5 text-xs text-[color:var(--text-muted)]">Remove</button>
            </li>
          ))}
        </ol>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-xs">
          <span className="text-[color:var(--text-muted)]">Add from your pins</span>
          <select
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            disabled={full || choices.length === 0}
            aria-label="Add from your pins"
            className="min-w-0 flex-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-sm disabled:opacity-60"
          >
            <option value="">{choices.length ? 'Choose a pin' : 'No more pins to add'}</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.subtitle ? `${c.label} (${c.subtitle})` : c.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={add} disabled={!pick || full} className="rounded-md border border-[color:var(--border-subtle)] px-3 py-1 text-xs disabled:opacity-60">Add</button>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button type="button" disabled={!dirty || busy} onClick={() => void save()} className="rounded-md bg-[color:var(--accent)] px-3 py-1 text-xs text-white disabled:opacity-60">Save default pins</button>
        {message && <span role={message.ok ? 'status' : 'alert'} className="text-xs text-[color:var(--text-muted)]">{message.text}</span>}
      </div>
    </section>
  );
}
