import { useState, type HTMLAttributes } from 'react';
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import type { Issue } from '../../lib/api';
import { KanbanDragPreview } from './KanbanDragPreview';
import { RankHintContext, preferIssueTargets, rankDrop, useRankHint, type RankPlace } from './rankDrag';

/** The grip used to drag an issue into a new place (AUT-75). */
export function RankHandle({ label = 'Drag to reorder', className = '', ...props }: HTMLAttributes<HTMLButtonElement> & { label?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`shrink-0 touch-none cursor-grab active:cursor-grabbing rounded p-0.5 text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] ${className}`}
      {...props}
    >
      <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 16 16" aria-hidden>
        <path d="M5 3a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 9a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM5 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z" />
      </svg>
    </button>
  );
}

/**
 * Drag and drop for a flat list of issues (list and table views): rows use useRankItem, and a drop calls
 * `onMove` with the issue it lands next to.
 */
export function IssueRankDnd({
  issues,
  getIssueKey,
  onMove,
  children,
}: {
  issues: Issue[];
  getIssueKey: (issue: Issue) => string;
  onMove: (issueId: string, targetId: string, place: RankPlace) => void;
  children: React.ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor));
  const { hint, onDragMove, onDragOver, clear } = useRankHint();
  const [activeId, setActiveId] = useState<string | null>(null);
  const active = activeId ? issues.find((i) => i._id === activeId) : undefined;

  function handleDragEnd(ev: DragEndEvent) {
    clear();
    setActiveId(null);
    const drop = rankDrop(ev);
    if (drop && 'target' in drop) onMove(String(ev.active.id), drop.target, drop.place);
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={preferIssueTargets}
      onDragStart={({ active: a }) => setActiveId(String(a.id))}
      onDragMove={onDragMove}
      onDragOver={onDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        clear();
        setActiveId(null);
      }}
    >
      <RankHintContext.Provider value={hint}>{children}</RankHintContext.Provider>
      <DragOverlay dropAnimation={null}>
        {active ? <KanbanDragPreview issueKey={getIssueKey(active)} title={active.title} /> : null}
      </DragOverlay>
    </DndContext>
  );
}
