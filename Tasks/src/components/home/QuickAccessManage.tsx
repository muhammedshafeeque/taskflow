import { useState } from 'react';
import { DndContext, KeyboardSensor, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { FiArrowDown, FiArrowUp, FiEdit2, FiMenu, FiX } from 'react-icons/fi';
import type { BookmarkItem } from '../../lib/api';
import { useBookmarks } from '../../contexts/useBookmarks';
import { moveTo } from '../../lib/moveTo';
import { useI18n } from '../../i18n/context';

const LABEL_MAX = 80;

function Row({
  item,
  index,
  count,
  onMove,
  onError,
}: {
  item: BookmarkItem;
  index: number;
  count: number;
  onMove: (id: string, by: -1 | 1) => void;
  onError: (text: string) => void;
}) {
  const { t } = useI18n();
  const { rename, unpin } = useBookmarks();
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(item.label);
  const drag = useDraggable({ id: item.id });
  const drop = useDroppable({ id: item.id });
  const style = drag.transform ? { transform: `translate3d(${drag.transform.x}px, ${drag.transform.y}px, 0)` } : undefined;

  const saveName = async () => {
    const res = await rename(item.id, label.trim());
    if (!res.ok) onError(res.error ?? t('Couldn’t rename this. Try again.'));
    setEditing(false);
  };

  return (
    <li
      ref={(el) => {
        drag.setNodeRef(el);
        drop.setNodeRef(el);
      }}
      style={style}
      className={`flex items-center gap-2 rounded-lg border bg-[color:var(--bg-surface)] px-2 py-1.5 ${drop.isOver && !drag.isDragging ? 'border-[color:var(--accent)]' : 'border-[color:var(--border-subtle)]'} ${drag.isDragging ? 'relative z-10 opacity-80 shadow-lg' : ''}`}
    >
      <button
        type="button"
        {...drag.listeners}
        {...drag.attributes}
        aria-label={t('Drag {name} to reorder', { name: item.label })}
        className="cursor-grab touch-none rounded p-2.5 sm:p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
      >
        <FiMenu className="h-3.5 w-3.5" aria-hidden />
      </button>
      {editing ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void saveName();
          }}
        >
          <input
            autoFocus
            aria-label={t('Name on Home')}
            value={label}
            maxLength={LABEL_MAX}
            placeholder={item.title}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setLabel(item.label);
                setEditing(false);
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] px-2 py-1 text-[13px] outline-none focus:border-[color:var(--accent)]"
          />
          <button type="submit" className="text-[12px] font-medium text-[color:var(--accent)]">
            {t('Save')}
          </button>
        </form>
      ) : (
        <span className="min-w-0 flex-1 truncate text-[13px]">{item.label}</span>
      )}
      <div className="flex shrink-0 items-center">
        <button type="button" data-pin-move={`${item.id}:up`} disabled={index === 0} onClick={() => onMove(item.id, -1)} aria-label={t('Move {name} up', { name: item.label })} className="rounded p-2.5 sm:p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] disabled:opacity-30">
          <FiArrowUp className="h-3.5 w-3.5" aria-hidden />
        </button>
        <button type="button" data-pin-move={`${item.id}:down`} disabled={index === count - 1} onClick={() => onMove(item.id, 1)} aria-label={t('Move {name} down', { name: item.label })} className="rounded p-2.5 sm:p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] disabled:opacity-30">
          <FiArrowDown className="h-3.5 w-3.5" aria-hidden />
        </button>
        {!editing && (
          <button
            type="button"
            onClick={() => {
              setLabel(item.customLabel ? item.label : '');
              setEditing(true);
            }}
            aria-label={t('Rename {name}', { name: item.label })}
            className="rounded p-2.5 sm:p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)]"
          >
            <FiEdit2 className="h-3.5 w-3.5" aria-hidden />
          </button>
        )}
        <button
          type="button"
          onClick={async () => {
            const res = await unpin(item.id);
            if (!res.ok) onError(res.error ?? t('Couldn’t unpin this. Try again.'));
          }}
          aria-label={t('Unpin {name}', { name: item.label })}
          className="rounded p-2.5 sm:p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 text-[color:var(--text-muted)] hover:text-[color:var(--danger,#ef4444)]"
        >
          <FiX className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>
    </li>
  );
}

/** Manage Quick access (AUT-389): drag or move to reorder, rename (empty goes back to the title), unpin. */
export default function QuickAccessManage() {
  const { t } = useI18n();
  const { items, reorder } = useBookmarks();
  const [error, setError] = useState('');
  const [said, setSaid] = useState('');
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor));
  const ids = items.map((i) => i.id);

  const save = async (next: string[], moved?: string) => {
    setError('');
    if (moved) {
      // Said aloud by screen readers.
      const name = items.find((i) => i.id === moved)?.label ?? '';
      setSaid(t('{name} moved to position {n} of {total}', { name, n: next.indexOf(moved) + 1, total: next.length }));
    }
    const res = await reorder(next);
    if (!res.ok) setError(res.error ?? t('Couldn’t save the new order. Try again.'));
  };

  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over) return;
    const next = moveTo(ids, String(e.active.id), String(e.over.id));
    if (next !== ids) void save(next, String(e.active.id));
  };

  const onMove = (id: string, by: -1 | 1) => {
    const i = ids.indexOf(id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const next = moveTo(ids, id, ids[j]);
    void save(next, id);
    // Keep focus on the item that moved: the same button, or the other one at the top or bottom.
    requestAnimationFrame(() => {
      const want = document.querySelector<HTMLButtonElement>(`[data-pin-move="${id}:${by < 0 ? 'up' : 'down'}"]`);
      const other = document.querySelector<HTMLButtonElement>(`[data-pin-move="${id}:${by < 0 ? 'down' : 'up'}"]`);
      (want && !want.disabled ? want : other)?.focus();
    });
  };

  if (!items.length) return <p className="text-[12px] text-[color:var(--text-muted)]">{t('Nothing pinned yet.')}</p>;
  return (
    <>
      <DndContext sensors={sensors} onDragEnd={onDragEnd}>
        <ul className="space-y-1.5" aria-label={t('Pinned items, in order')}>
          {items.map((item, index) => (
            <Row key={item.id} item={item} index={index} count={items.length} onMove={onMove} onError={setError} />
          ))}
        </ul>
      </DndContext>
      <p aria-live="polite" className="sr-only">
        {said}
      </p>
      {error && (
        <p role="alert" className="mt-2 text-[12px] text-[color:var(--danger,#ef4444)]">
          {error}
        </p>
      )}
    </>
  );
}
