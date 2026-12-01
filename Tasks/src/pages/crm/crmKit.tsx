import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FiEdit2, FiMoreHorizontal, FiTrash2 } from 'react-icons/fi';

/** Shared building blocks for CRM screens — generic layout comes from the resources kit. */
export {
  Chip,
  EmptyState,
  ErrorBanner,
  Field,
  LoadingBlock,
  Modal,
  Segmented,
  Stat,
} from '../resources/resourceKit';
import { PageShell } from '../resources/resourceKit';

export function CrmShell(props: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return <PageShell eyebrow="CRM" {...props} />;
}

/** Compact ⋯ menu with Edit / Delete (and any extra items). */
export function RowMenu({
  onEdit,
  onDelete,
  extra = [],
  label = 'Actions',
}: {
  onEdit?: () => void;
  onDelete?: () => void;
  extra?: Array<{ label: string; icon?: ReactNode; onClick: () => void }>;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const items = [
    ...(onEdit ? [{ label: 'Edit', icon: <FiEdit2 />, onClick: onEdit, danger: false }] : []),
    ...extra.map((x) => ({ ...x, danger: false })),
    ...(onDelete ? [{ label: 'Delete', icon: <FiTrash2 />, onClick: onDelete, danger: true }] : []),
  ];
  if (!items.length) return null;
  return (
    <div ref={ref} className="relative inline-block" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
        className="p-1.5 rounded-md text-[color:var(--text-muted)] hover:text-[color:var(--text-primary)] hover:bg-[color:var(--bg-elevated)]"
      >
        <FiMoreHorizontal />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 min-w-[150px] rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-modal)] shadow-xl py-1 animate-scale-in">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.preventDefault();
                setOpen(false);
                it.onClick();
              }}
              className={`w-full flex items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-[color:var(--bg-elevated)] ${
                it.danger ? 'text-red-400' : ''
              }`}
            >
              <span className="opacity-70">{it.icon}</span>
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Small inline toast-style notice for errors from save/delete. */
export function Notice({ message, onClose }: { message: string | null; onClose: () => void }) {
  if (!message) return null;
  return (
    <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-sm text-red-400 flex items-center justify-between gap-3">
      <span>{message}</span>
      <button type="button" className="text-xs underline" onClick={onClose}>
        Dismiss
      </button>
    </div>
  );
}
