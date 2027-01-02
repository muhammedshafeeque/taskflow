import { canOpenMyPage, findMyPage, MY_PAGES } from './myWorkspacePages';

/**
 * My Workspace in the Ctrl+K search (AUT-406): every page, and the common actions, with the other words people
 * type for them. An action only opens its page or form; nothing is sent from search alone.
 */
export interface MyCommand {
  id: string;
  label: string;
  kind: 'page' | 'action';
  to: string;
  /** The page whose permission it needs. */
  page: string;
  keywords: string[];
}

const PAGE_WORDS: Record<string, string[]> = {
  overview: ['my workspace', 'me', 'self service', 'dashboard'],
  leave: ['vacation', 'time off', 'holiday request', 'absence', 'pto', 'leave balance'],
  attendance: ['present', 'check in', 'mark attendance'],
  shift: ['roster', 'schedule', 'working hours'],
  holidays: ['public holiday', 'festival', 'bank holiday', 'holiday'],
  payslips: ['salary', 'pay slip', 'payroll', 'wage', 'income'],
  expenses: ['reimbursement', 'claim', 'bill'],
  purchases: ['buy', 'purchase', 'order'],
  profile: ['my details', 'bank account', 'address', 'letters'],
  documents: ['files', 'certificates'],
  assets: ['laptop', 'equipment', 'devices'],
  checklists: ['onboarding', 'exit', 'tasks'],
  training: ['course', 'learning', 'certification'],
  surveys: ['feedback', 'poll'],
  directory: ['people', 'colleagues', 'phone'],
  assistant: ['help', 'question', 'hr'],
  policies: ['policy', 'handbook', 'rules'],
  cases: ['warning', 'grievance', 'complaint'],
  resign: ['resignation', 'quit', 'notice period'],
};

const ACTIONS: MyCommand[] = [
  { id: 'apply-leave', label: 'Apply for leave', kind: 'action', to: '/me/leave?apply=1', page: 'leave', keywords: ['leave', 'vacation', 'time off', 'request leave', 'pto'] },
  { id: 'clock', label: 'Clock in / out', kind: 'action', to: '/me/attendance', page: 'attendance', keywords: ['clock in', 'clock out', 'punch', 'check in', 'check out'] },
  { id: 'correction', label: 'Request correction', kind: 'action', to: '/me/attendance?request=correction', page: 'attendance', keywords: ['attendance correction', 'fix attendance', 'missed punch'] },
  { id: 'wfh', label: 'Work from home', kind: 'action', to: '/me/attendance?request=wfh', page: 'attendance', keywords: ['wfh', 'remote', 'work from home'] },
  { id: 'new-claim', label: 'New expense claim', kind: 'action', to: '/me/expenses?new=1', page: 'expenses', keywords: ['expense', 'reimbursement', 'claim', 'bill'] },
];

export const MY_COMMANDS: MyCommand[] = [
  ...MY_PAGES.filter((p) => !p.managersOnly).map((p) => ({ id: p.id, label: p.label, kind: 'page' as const, to: `/me/${p.id}`, page: p.id, keywords: PAGE_WORDS[p.id] ?? [] })),
  ...ACTIONS,
];

type User = { permissions?: string[]; role?: string } | null | undefined;

/** The pages and actions that match what was typed and that this person may open, best matches first. */
export function matchMyCommands(query: string, user: User, limit = 6): MyCommand[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (q.length < 2) return [];
  const scored: Array<{ c: MyCommand; score: number }> = [];
  for (const c of MY_COMMANDS) {
    const page = findMyPage(c.page);
    if (!page || !canOpenMyPage(user, page, false)) continue;
    const label = c.label.toLowerCase();
    const words = c.keywords.map((k) => k.toLowerCase());
    let score = 0;
    if (label === q) score = 100;
    else if (label.startsWith(q)) score = 80;
    else if (words.includes(q)) score = 70;
    else if (label.includes(q)) score = 60;
    else if (words.some((w) => w.startsWith(q) || q.startsWith(w))) score = 50;
    else if (words.some((w) => w.includes(q))) score = 40;
    if (score) scored.push({ c, score: score + (c.kind === 'page' ? 1 : 0) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.c);
}
