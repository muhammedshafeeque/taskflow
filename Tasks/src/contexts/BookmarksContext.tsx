import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { bookmarksApi, type BookmarkItem, type BookmarkPin, type RecordType } from '../lib/api';
import { useAuth } from './useAuth';
import { BookmarksContext, type BookmarksContextValue, type PinResult } from './useBookmarks';
import { importProjectStars } from '../lib/projectStars';

/**
 * Loads the person's Quick Access pins once per workspace and keeps them in step (AUT-386). The list is keyed by
 * the active workspace, so switching workspace never shows another workspace's pins.
 */
export function BookmarksProvider({ children }: { children: ReactNode }) {
  const { token, user } = useAuth();
  const workspace = user?.userType === 'taskflow' ? (user.activeOrganizationId ?? '') : '';
  const key = token && workspace ? `${user?.id}|${workspace}` : '';
  const [state, setState] = useState<{ key: string; items: BookmarkItem[]; hiddenCount: number; limit: number; loaded: boolean; error?: boolean }>({
    key: '',
    items: [],
    hiddenCount: 0,
    limit: 50,
    loaded: false,
  });
  const keyRef = useRef(key);
  useEffect(() => {
    keyRef.current = key;
  }, [key]);

  const refresh = useCallback(async () => {
    const forKey = keyRef.current;
    if (!token || !forKey) return;
    const res = await bookmarksApi.list(token);
    // A reply that arrives after a workspace switch belongs to the old workspace.
    if (keyRef.current !== forKey) return;
    if (!res.success || !res.data) {
      setState((s) => ({ ...(s.key === forKey ? s : { items: [], hiddenCount: 0, limit: 50 }), key: forKey, loaded: true, error: true }));
      return;
    }
    setState({ key: forKey, items: res.data.items, hiddenCount: res.data.hiddenCount, limit: res.data.limit, loaded: true, error: false });
  }, [token]);

  useEffect(() => {
    if (!key) return;
    void refresh();
  }, [key, refresh]);

  // Only the current workspace's list is ever shown.
  const current = state.key === key ? state : { key, items: [] as BookmarkItem[], hiddenCount: 0, limit: 50, loaded: false, error: false };

  const pin = useCallback(
    async (p: BookmarkPin): Promise<PinResult> => {
      if (!token) return { ok: false, error: 'Sign in again to pin this.' };
      const res = await bookmarksApi.pin(p, token);
      if (!res.success || !res.data) {
        return { ok: false, error: res.message ?? 'Couldn’t pin this. Try again.', atLimit: res.status === 409 };
      }
      const item = res.data.item;
      setState((s) => (s.key !== keyRef.current ? s : { ...s, items: s.items.some((i) => i.id === item.id) ? s.items : [...s.items, item] }));
      return { ok: true, item };
    },
    [token]
  );

  const unpin = useCallback(
    async (id: string) => {
      if (!token) return { ok: false, error: 'Sign in again.' };
      let before: BookmarkItem[] = [];
      setState((s) => {
        before = s.items;
        return { ...s, items: s.items.filter((i) => i.id !== id) };
      });
      const res = await bookmarksApi.unpin(id, token);
      if (!res.success) {
        setState((s) => ({ ...s, items: before }));
        return { ok: false, error: res.message ?? 'Couldn’t unpin this. Try again.' };
      }
      return { ok: true };
    },
    [token]
  );

  const rename = useCallback(
    async (id: string, label: string) => {
      if (!token) return { ok: false, error: 'Sign in again.' };
      const res = await bookmarksApi.rename(id, label, token);
      if (!res.success || !res.data) return { ok: false, error: res.message ?? 'Couldn’t rename this. Try again.' };
      const item = res.data.item;
      setState((s) => ({ ...s, items: s.items.map((i) => (i.id === id ? item : i)) }));
      return { ok: true };
    },
    [token]
  );

  const reorder = useCallback(
    async (ids: string[]) => {
      if (!token) return { ok: false, error: 'Sign in again.' };
      let before: BookmarkItem[] = [];
      setState((s) => {
        before = s.items;
        const byId = new Map(s.items.map((i) => [i.id, i]));
        return { ...s, items: ids.map((x) => byId.get(x)).filter((x): x is BookmarkItem => Boolean(x)) };
      });
      const res = await bookmarksApi.reorder(ids, token);
      if (!res.success || !res.data) {
        setState((s) => ({ ...s, items: before }));
        return { ok: false, error: res.message ?? 'Couldn’t save the new order. Try again.' };
      }
      const data = res.data;
      setState((s) => ({ ...s, items: data.items, hiddenCount: data.hiddenCount }));
      return { ok: true };
    },
    [token]
  );

  const removeUnavailable = useCallback(async () => {
    if (!token) return { ok: false, error: 'Sign in again.' };
    const res = await bookmarksApi.removeUnavailable(token);
    if (!res.success) return { ok: false, error: res.message ?? 'Couldn’t remove them. Try again.' };
    setState((s) => ({ ...s, hiddenCount: 0 }));
    return { ok: true };
  }, [token]);

  // Old browser-only project stars become pins, once, after the first list loads (AUT-391).
  const imported = useRef(false);
  const readyToImport = current.loaded && !current.error && Boolean(key);
  useEffect(() => {
    if (!readyToImport || imported.current) return;
    imported.current = true;
    void importProjectStars(pin);
  }, [readyToImport, pin]);

  const findRecord = useCallback(
    (type: RecordType, id: string) => current.items.find((i) => i.kind === 'record' && i.recordType === type && i.recordId === id),
    [current.items]
  );
  const findScreen = useCallback((path: string) => current.items.find((i) => i.kind === 'screen' && i.link === path), [current.items]);

  const value = useMemo<BookmarksContextValue>(
    () => ({
      items: current.items,
      hiddenCount: current.hiddenCount,
      limit: current.limit,
      loaded: current.loaded,
      error: Boolean(current.error),
      findRecord,
      findScreen,
      pin,
      unpin,
      rename,
      reorder,
      removeUnavailable,
      refresh,
    }),
    [current.items, current.hiddenCount, current.limit, current.loaded, current.error, findRecord, findScreen, pin, unpin, rename, reorder, removeUnavailable, refresh]
  );

  return <BookmarksContext.Provider value={value}>{children}</BookmarksContext.Provider>;
}
