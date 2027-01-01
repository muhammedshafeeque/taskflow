import { parseScreenPath } from '@shared/screenModules';
import type { PinType } from './api';

/**
 * What "Pin this page" pins (AUT-387): the record when the page is a record's own page, else the screen with
 * its filters. Record pages follow the links in the server's record registry (recordTypes.ts).
 */
export type PinTarget = { kind: 'record'; recordType: PinType; recordId: string } | { kind: 'screen'; path: string } | { kind: 'none' };

const ID = '([a-f0-9]{24})';

/** Record pages by path. */
const RECORD_PATHS: Array<[RegExp, PinType]> = [
  [new RegExp(`^/crm/leads/${ID}$`), 'lead'],
  [new RegExp(`^/crm/deals/${ID}$`), 'deal'],
  [new RegExp(`^/crm/quotes/${ID}$`), 'quote'],
  [new RegExp(`^/crm/accounts/${ID}$`), 'account'],
  [new RegExp(`^/contracts/${ID}$`), 'contract'],
  [new RegExp(`^/customers/${ID}$`), 'customer'],
  [new RegExp(`^/projects/${ID}$`), 'project'],
  [new RegExp(`^/billing/invoices/${ID}$`), 'invoice'],
  [new RegExp(`^/employees/${ID}$`), 'employee'],
  [new RegExp(`^/crm/campaigns/${ID}$`), 'campaign'],
  [new RegExp(`^/projects/[a-f0-9]{24}/sprints/${ID}/report$`), 'sprint'],
];

/** List pages that open one record in a drawer by a query parameter: that record is what gets pinned. */
const RECORD_PARAMS: Array<[string, string, PinType]> = [
  ['/service/tickets', 'ticket', 'ticket'],
  ['/assets/inventory', 'asset', 'asset'],
  ['/procurement/pos', 'po', 'purchase_order'],
  ['/assets/cmdb', 'ci', 'ci'],
];
/** Boards open one board by `?board=` inside a project (AUT-393). */
const BOARDS_PAGE = /^\/projects\/[a-f0-9]{24}\/boards$/;

/**
 * Query parameters that only hold the state of one visit (an open dialog or drawer, a highlighted row, where
 * the visit came from). They are left out of a pinned screen; filters, tabs and views are kept.
 */
export const SESSION_PARAMS = ['drawer', 'modal', 'dialog', 'open', 'preview', 'edit', 'new', 'create', 'highlight', 'focus', 'from', 'ref', 'returnTo', 'ticket', 'asset', 'po', 'ci', 'issue', 'selected', 'savedFilter'];

const ISSUE_PAGE = /^\/projects\/[^/]+\/issues\/[^/]+$/;

export function pinTargetFor(pathname: string, search = ''): PinTarget {
  const path = pathname.replace(/\/+$/, '') || '/';
  // An issue page has its own Pin button, and its address holds the issue key, not its id.
  if (ISSUE_PAGE.test(path)) return { kind: 'none' };
  for (const [re, type] of RECORD_PATHS) {
    const m = re.exec(path);
    if (m) return { kind: 'record', recordType: type, recordId: m[1] };
  }
  const params = new URLSearchParams(search);
  const board = params.get('board');
  if (BOARDS_PAGE.test(path) && board && /^[a-f0-9]{24}$/.test(board)) return { kind: 'record', recordType: 'board', recordId: board };
  for (const [base, param, type] of RECORD_PARAMS) {
    const v = params.get(param);
    if (path === base && v && /^[a-f0-9]{24}$/.test(v)) return { kind: 'record', recordType: type, recordId: v };
  }
  for (const p of SESSION_PARAMS) params.delete(p);
  params.sort();
  const qs = params.toString();
  const parsed = parseScreenPath(`${path}${qs ? `?${qs}` : ''}`);
  if (!parsed || path === '/') return { kind: 'none' };
  return { kind: 'screen', path: parsed.path };
}
