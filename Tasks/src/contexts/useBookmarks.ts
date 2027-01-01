import { createContext, useContext } from 'react';
import type { BookmarkItem, BookmarkPin, RecordType } from '../lib/api';

export type PinResult = { ok: true; item: BookmarkItem } | { ok: false; error: string; atLimit?: boolean };

export interface BookmarksContextValue {
  items: BookmarkItem[];
  hiddenCount: number;
  limit: number;
  loaded: boolean;
  /** The last list load failed; the rest of the page still works (AUT-388). */
  error: boolean;
  /** The pin of this record or screen path, if it is pinned. */
  findRecord: (type: RecordType, id: string) => BookmarkItem | undefined;
  findScreen: (path: string) => BookmarkItem | undefined;
  pin: (pin: BookmarkPin) => Promise<PinResult>;
  unpin: (id: string) => Promise<{ ok: boolean; error?: string }>;
  rename: (id: string, label: string) => Promise<{ ok: boolean; error?: string }>;
  reorder: (ids: string[]) => Promise<{ ok: boolean; error?: string }>;
  removeUnavailable: () => Promise<{ ok: boolean; error?: string }>;
  refresh: () => Promise<void>;
}

export const BookmarksContext = createContext<BookmarksContextValue | null>(null);

const none = async () => ({ ok: false as const, error: 'Not available' });

/** Quick Access pins of the signed-in person in the active workspace (AUT-386). */
export function useBookmarks(): BookmarksContextValue {
  const ctx = useContext(BookmarksContext);
  if (ctx) return ctx;
  return {
    items: [],
    hiddenCount: 0,
    limit: 50,
    loaded: false,
    error: false,
    findRecord: () => undefined,
    findScreen: () => undefined,
    pin: none,
    unpin: none,
    rename: none,
    reorder: none,
    removeUnavailable: none,
    refresh: async () => undefined,
  };
}
