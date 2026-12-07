/**
 * Drag and drop to prioritise issues (AUT-75). Every issue card or row is both draggable (by its handle) and a
 * drop target; dropping on the top half of another issue places it before that issue, on the bottom half after.
 * The move is saved with issuesApi.rank, which keeps one order per project across lists, boards and backlog.
 */
import { createContext, useCallback, useContext, useState } from 'react';
import {
  pointerWithin,
  useDraggable,
  useDroppable,
  type Active,
  type CollisionDetection,
  type DragMoveEvent,
  type Over,
} from '@dnd-kit/core';

export type RankPlace = 'before' | 'after';
export interface RankHint {
  /** The issue the dragged one would be placed next to. */
  overId: string;
  place: RankPlace;
}

const PREFIX = 'rank:';
export const rankDropId = (issueId: string) => `${PREFIX}${issueId}`;

/** The issue id behind a drop target made by useRankItem, or null for other targets (columns…). */
export function rankTargetId(dropId: unknown): string | null {
  const s = String(dropId ?? '');
  return s.startsWith(PREFIX) ? s.slice(PREFIX.length) : null;
}

/** Above or below the middle of the issue under the pointer (or under the dragged card, from the keyboard). */
export function rankPlacement(ev: { active: Active; over: Over | null; delta: { y: number }; activatorEvent: Event | null }): RankPlace {
  const over = ev.over;
  if (!over) return 'after';
  const middle = over.rect.top + over.rect.height / 2;
  const start = ev.activatorEvent as (Event & { clientY?: number }) | null;
  if (start && typeof start.clientY === 'number') return start.clientY + ev.delta.y < middle ? 'before' : 'after';
  const r = ev.active.rect.current.translated ?? ev.active.rect.current.initial;
  return r && r.top + r.height / 2 < middle ? 'before' : 'after';
}

/** Where a drop lands: next to an issue (`target`), or on another drop area such as a column (`area`). */
export function rankDrop(ev: { active: Active; over: Over | null; delta: { y: number }; activatorEvent: Event | null }):
  | { target: string; place: RankPlace }
  | { area: string }
  | null {
  if (!ev.over) return null;
  const target = rankTargetId(ev.over.id);
  if (target === null) return { area: String(ev.over.id) };
  if (target === String(ev.active.id)) return null;
  return { target, place: rankPlacement(ev) };
}

/** Prefer the issue under the pointer over the column around it; never the dragged issue itself. */
export const preferIssueTargets: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const self = rankDropId(String(args.active.id));
  const issues = hits.filter((h) => rankTargetId(h.id) !== null && h.id !== self);
  return issues.length ? issues : hits.filter((h) => rankTargetId(h.id) === null);
};

/** `list` with `activeId` moved before or after `targetId` (and changed by `patch`), for an instant update. */
export function moveInList<T extends { _id: string }>(
  list: T[],
  activeId: string,
  targetId: string,
  place: RankPlace,
  patch?: Partial<T>
): T[] {
  const moving = list.find((i) => i._id === activeId);
  if (!moving) return list;
  const rest = list.filter((i) => i._id !== activeId);
  const at = rest.findIndex((i) => i._id === targetId);
  if (at < 0) return list;
  const next = [...rest];
  next.splice(place === 'before' ? at : at + 1, 0, { ...moving, ...patch });
  return next;
}

/** The API body for a drop next to `targetId`. */
export const rankMove = (targetId: string, place: RankPlace) =>
  place === 'before' ? { before: targetId } : { after: targetId };

/** A line above or below the issue the dragged one will land next to. */
export function rankLineClass(place: RankPlace | null, inset = false): string {
  if (!place) return '';
  if (inset) return place === 'before' ? 'shadow-[inset_0_2px_0_0_var(--accent)]' : 'shadow-[inset_0_-2px_0_0_var(--accent)]';
  return place === 'before' ? 'shadow-[0_-3px_0_0_var(--accent)]' : 'shadow-[0_3px_0_0_var(--accent)]';
}

export const RankHintContext = createContext<RankHint | null>(null);

/** Tracks where the dragged issue would land; spread the handlers on DndContext and provide `hint`. */
export function useRankHint() {
  const [hint, setHint] = useState<RankHint | null>(null);
  const update = useCallback((ev: DragMoveEvent) => {
    const drop = rankDrop(ev);
    if (!drop || !('target' in drop)) {
      setHint((h) => (h ? null : h));
      return;
    }
    setHint((h) => (h && h.overId === drop.target && h.place === drop.place ? h : { overId: drop.target, place: drop.place }));
  }, []);
  const clear = useCallback(() => setHint(null), []);
  return { hint, onDragMove: update, onDragOver: update, clear };
}

/** Makes an issue card or row draggable by its handle and a place to drop other issues. */
export function useRankItem(issueId: string, disabled = false) {
  const drag = useDraggable({ id: issueId, disabled });
  const drop = useDroppable({ id: rankDropId(issueId), disabled });
  const hint = useContext(RankHintContext);
  const dragRef = drag.setNodeRef;
  const dropRef = drop.setNodeRef;
  const setNodeRef = useCallback(
    (el: HTMLElement | null) => {
      dragRef(el);
      dropRef(el);
    },
    [dragRef, dropRef]
  );
  const place = hint && hint.overId === issueId && !drag.isDragging ? hint.place : null;
  return {
    setNodeRef,
    handleProps: { ...drag.listeners, ...drag.attributes },
    isDragging: drag.isDragging,
    transform: drag.transform,
    place,
  };
}
