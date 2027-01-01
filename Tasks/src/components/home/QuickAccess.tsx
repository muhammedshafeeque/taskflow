import { useState, type ComponentType } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import QuickAccessManage from './QuickAccessManage';
import { useIsPhone } from '../../hooks/useIsPhone';
import {
  FiBook,
  FiBriefcase,
  FiColumns,
  FiFilter,
  FiSend,
  FiZap,
  FiCheckSquare,
  FiCpu,
  FiDollarSign,
  FiFile,
  FiFileText,
  FiFolder,
  FiLayout,
  FiLifeBuoy,
  FiMonitor,
  FiShoppingCart,
  FiTarget,
  FiTrendingUp,
  FiUser,
  FiUsers,
} from 'react-icons/fi';
import type { BookmarkItem, PinType } from '../../lib/api';
import { useBookmarks } from '../../contexts/useBookmarks';
import { useI18n } from '../../i18n/context';
import { ModuleLoader } from '../loaders/ModuleLoader';

export const QUICK_ACCESS_SHOWN = 12;
/** Fewer on phones, so the modules list stays on screen (AUT-390). */
export const QUICK_ACCESS_SHOWN_PHONE = 6;

const TYPE_ICON: Record<PinType, ComponentType<{ className?: string; 'aria-hidden'?: boolean }>> = {
  lead: FiTarget,
  deal: FiTrendingUp,
  quote: FiFileText,
  contract: FiFile,
  account: FiBriefcase,
  customer: FiUsers,
  project: FiFolder,
  issue: FiCheckSquare,
  invoice: FiDollarSign,
  ticket: FiLifeBuoy,
  employee: FiUser,
  asset: FiMonitor,
  purchase_order: FiShoppingCart,
  ci: FiCpu,
  doc_page: FiFileText,
  doc_space: FiBook,
  board: FiColumns,
  sprint: FiZap,
  saved_filter: FiFilter,
  campaign: FiSend,
};

const TYPE_NAME: Record<PinType, string> = {
  doc_page: 'Doc page',
  doc_space: 'Doc space',
  board: 'Board',
  sprint: 'Sprint',
  saved_filter: 'Saved filter',
  campaign: 'Campaign',
  lead: 'Lead',
  deal: 'Deal',
  quote: 'Quotation',
  contract: 'Contract',
  account: 'Account',
  customer: 'Customer',
  project: 'Project',
  issue: 'Issue',
  invoice: 'Invoice',
  ticket: 'Ticket',
  employee: 'Employee',
  asset: 'Asset',
  purchase_order: 'Purchase order',
  ci: 'Configuration item',
};

function QuickItem({ item }: { item: BookmarkItem }) {
  const { t } = useI18n();
  const Icon = item.kind === 'record' && item.recordType ? TYPE_ICON[item.recordType] : FiLayout;
  const kindName = item.kind === 'record' && item.recordType ? t(TYPE_NAME[item.recordType]) : t('Page');
  return (
    <li>
      <Link
        to={item.link}
        className="group flex min-h-[44px] min-w-0 items-center gap-2.5 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 transition hover:border-[color:var(--accent)]/40 hover:bg-[color:var(--bg-elevated)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[color:var(--bg-elevated)] text-[color:var(--text-muted)] group-hover:text-[color:var(--accent)]" title={kindName}>
          <Icon className="h-3.5 w-3.5" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-[color:var(--text-primary)]">
            <span className="sr-only">{kindName}: </span>
            {item.label}
          </span>
          <span className="block truncate text-[11px] text-[color:var(--text-muted)]">
            {item.subtitle || (item.customLabel && item.kind === 'record' ? item.title : kindName)}
          </span>
        </span>
        {item.status && (
          <span className="shrink-0 rounded-full border border-[color:var(--border-subtle)] px-2 py-0.5 text-[10px] capitalize text-[color:var(--text-muted)]">
            {item.status.replace(/_/g, ' ')}
          </span>
        )}
      </Link>
    </li>
  );
}

/** Quick Access on Home: the person's own pins in this workspace, one click away (AUT-388). */
export default function QuickAccess() {
  const { t } = useI18n();
  const { items, hiddenCount, loaded, error, refresh, removeUnavailable } = useBookmarks();
  const [showAll, setShowAll] = useState(false);
  const [params, setParams] = useSearchParams();
  // Opened from Home's own toggle, or from the limit message's "Manage pins" link (?manage=pins).
  const managing = params.get('manage') === 'pins';
  const setManaging = (on: boolean) => {
    const next = new URLSearchParams(params);
    if (on) next.set('manage', 'pins');
    else next.delete('manage');
    setParams(next, { replace: true });
  };
  const [removing, setRemoving] = useState(false);
  const phone = useIsPhone();
  const first = phone ? QUICK_ACCESS_SHOWN_PHONE : QUICK_ACCESS_SHOWN;
  const shown = showAll ? items : items.slice(0, first);

  return (
    <section aria-labelledby="quick-access-title" className="shrink-0 border-b border-[color:var(--border-subtle)] px-4 py-3.5 sm:px-6">
      <div className="mb-2.5 flex items-baseline justify-between gap-3">
        <h2 id="quick-access-title" className="text-[11px] font-semibold tracking-[0.14em] text-[color:var(--text-muted)] uppercase">
          {t('Quick access')}
        </h2>
        {items.length > 0 && (
          <button type="button" onClick={() => setManaging(!managing)} aria-pressed={managing} className="min-h-[44px] px-1 text-[11px] font-medium text-[color:var(--accent)] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 sm:min-h-0">
            {managing ? t('Done') : t('Manage')}
          </button>
        )}
      </div>

      {!loaded ? (
        <ModuleLoader size="inline" module="app" label={t('Loading your pins…')} />
      ) : error && !items.length ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">
          {t('Couldn’t load your pins.')}{' '}
          <button type="button" onClick={() => void refresh()} className="font-medium text-[color:var(--accent)] hover:underline">
            {t('Try again')}
          </button>
        </p>
      ) : managing && items.length > 0 ? (
        <QuickAccessManage />
      ) : items.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">
          {t('Pin projects, leads, quotations or any page with the pin button to see them here.')}
        </p>
      ) : (
        <>
          <ul aria-labelledby="quick-access-title" className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((item) => (
              <QuickItem key={item.id} item={item} />
            ))}
          </ul>
          {items.length > first && (
            <button type="button" onClick={() => setShowAll((v) => !v)} className="mt-2 min-h-[44px] text-[12px] font-medium text-[color:var(--accent)] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]/60 sm:min-h-0" aria-expanded={showAll}>
              {showAll ? t('Show fewer') : t('Show all ({n})', { n: items.length })}
            </button>
          )}
        </>
      )}

      {hiddenCount > 0 && (
        <p className="mt-2 text-[11px] text-[color:var(--text-muted)]">
          {hiddenCount === 1 ? t('1 pinned item is no longer available.') : t('{n} pinned items are no longer available.', { n: hiddenCount })}{' '}
          <button
            type="button"
            disabled={removing}
            onClick={async () => {
              setRemoving(true);
              await removeUnavailable();
              setRemoving(false);
            }}
            className="font-medium text-[color:var(--accent)] hover:underline disabled:opacity-60"
          >
            {hiddenCount === 1 ? t('Remove it') : t('Remove them')}
          </button>
        </p>
      )}
    </section>
  );
}
