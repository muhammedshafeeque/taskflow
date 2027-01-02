import { canAny } from '../../utils/moduleAccess';

/**
 * The pages of My Workspace (AUT-404), grouped by task. Each has its own address, /me/<id>; the ids are the
 * old tab names, so links such as /me?tab=payslips in notifications and emails still land on the same page.
 */
export const SELF_PERMS = {
  profile: 'taskflow.self.profile.read',
  leave: 'taskflow.self.leave.apply',
  attendance: 'taskflow.self.attendance.mark',
  payslip: 'taskflow.self.payslip.read',
  expense: 'taskflow.self.expense.claim',
  asset: 'taskflow.self.asset.read',
  directory: 'taskflow.self.directory.read',
} as const;

export const SELF_SERVICE_PERMISSIONS: string[] = Object.values(SELF_PERMS);

export type MyPageGroup = 'Time & leave' | 'Pay & claims' | 'My info' | 'Growth' | 'Company & help' | 'My team';

export interface MyPage {
  id: string;
  label: string;
  /** No group: listed on its own at the top (Overview). */
  group?: MyPageGroup;
  /** Needs this self-service permission; without one, any self-service permission will do. */
  perm?: string;
  /** Only for people who manage someone. */
  managersOnly?: boolean;
}

export const MY_PAGES: readonly MyPage[] = [
  // Today's information and common actions (AUT-405); the default page.
  { id: 'overview', label: 'Overview' },
  { id: 'leave', label: 'Leave', group: 'Time & leave', perm: SELF_PERMS.leave },
  { id: 'attendance', label: 'Attendance', group: 'Time & leave', perm: SELF_PERMS.attendance },
  { id: 'shift', label: 'My shift', group: 'Time & leave' },
  { id: 'holidays', label: 'Holidays', group: 'Time & leave' },
  { id: 'payslips', label: 'Payslips', group: 'Pay & claims', perm: SELF_PERMS.payslip },
  { id: 'expenses', label: 'Expense claims', group: 'Pay & claims', perm: SELF_PERMS.expense },
  { id: 'purchases', label: 'Purchase requests', group: 'Pay & claims' },
  { id: 'profile', label: 'My profile', group: 'My info', perm: SELF_PERMS.profile },
  { id: 'documents', label: 'Documents', group: 'My info' },
  { id: 'assets', label: 'My assets', group: 'My info', perm: SELF_PERMS.asset },
  { id: 'checklists', label: 'Checklists', group: 'My info' },
  { id: 'training', label: 'Training', group: 'Growth' },
  { id: 'surveys', label: 'Surveys', group: 'Growth' },
  { id: 'directory', label: 'Directory', group: 'Company & help', perm: SELF_PERMS.directory },
  { id: 'assistant', label: 'Ask HR assistant', group: 'Company & help' },
  { id: 'policies', label: 'Policies', group: 'Company & help' },
  { id: 'cases', label: 'Warnings & grievances', group: 'Company & help' },
  { id: 'resign', label: 'Resign', group: 'Company & help' },
  { id: 'team', label: 'My team', group: 'My team', managersOnly: true },
];

type PageUser = { permissions?: string[]; role?: string } | null | undefined;

export function canUseSelfService(user: PageUser): boolean {
  return canAny(user, ...SELF_SERVICE_PERMISSIONS);
}

/** Whether this person may open the page. */
export function canOpenMyPage(user: PageUser, page: MyPage, manages: boolean): boolean {
  if (!canUseSelfService(user)) return false;
  if (page.managersOnly && !manages) return false;
  return page.perm ? canAny(user, page.perm) : true;
}

export function visibleMyPages(user: PageUser, manages: boolean): MyPage[] {
  return MY_PAGES.filter((p) => canOpenMyPage(user, p, manages));
}

export function findMyPage(id: string | undefined): MyPage | undefined {
  return MY_PAGES.find((p) => p.id === id);
}

/** Where /me opens: Overview (AUT-405), which every self-service user may see. */
export function defaultMyPage(user: PageUser, manages: boolean): MyPage | undefined {
  const pages = visibleMyPages(user, manages);
  return pages.find((p) => p.id === 'overview') ?? pages[0];
}
