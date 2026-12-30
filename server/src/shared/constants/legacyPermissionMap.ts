/**
 * Maps colon-era permission codes (DB / old routes) to dot-notation strings.
 * Use in one-off migrations and when reading legacy documents.
 */
import { ALL_PROJECT_PERMISSIONS, CUSTOMER_PERMISSIONS, PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from './permissions';

const TF = TASK_FLOW_PERMISSIONS;
const PF = PROJECT_PERMISSIONS;
const CF = CUSTOMER_PERMISSIONS;

export const LEGACY_COLON_TO_DOT: Record<string, string> = {
  'inbox:read': TF.INBOX.INBOX.READ,

  'users:list': TF.AUTH.USER.LIST,
  'users:invite': TF.AUTH.USER.CREATE,
  'users:edit': TF.AUTH.USER.UPDATE,

  'designations:manage': TF.TASKFLOW.HR.DESIGNATION_MANAGE,
  'roles:manage': TF.AUTH.ROLE.MANAGE_ALL,

  'projects:list': TF.PROJECT.PROJECT.LIST,
  'projects:listAll': TF.TASKFLOW.PROJECT.LIST_ALL,
  'projects:create': TF.PROJECT.PROJECT.CREATE,

  'analytics:view': TF.TASKFLOW.ANALYTICS.VIEW,
  'reports:view': TF.TASKFLOW.REPORT.READ,
  'reports:create': TF.TASKFLOW.REPORT.CREATE,

  'license:view': TF.TASKFLOW.LICENSE.VIEW,

  'customers:manage': TF.TASKFLOW.CUSTOMER_PORTAL.ORG_MANAGE,
  'customers:view': TF.TASKFLOW.CUSTOMER_PORTAL.ORG_VIEW,
  'customer-requests:approve': TF.TASKFLOW.CUSTOMER_PORTAL.REQUEST_APPROVE,

  'project:view': PF.ISSUE.ISSUE.READ,
  'project:edit': PF.SETTING.PROJECT_SETTING.UPDATE,
  'project:delete': PF.SCOPE.DELETE,
  'project:manageMembers': PF.MEMBER.INVITATIONS_MANAGE,

  'issues:view': PF.ISSUE.ISSUE.READ,
  'issues:create': PF.ISSUE.ISSUE.CREATE,
  'issues:edit': PF.ISSUE.ISSUE.UPDATE,
  'issues:delete': PF.ISSUE.ISSUE.DELETE,

  'boards:view': PF.BOARD.BOARD.READ,
  'boards:edit': PF.BOARD.BOARD.UPDATE,

  'sprints:view': PF.SPRINT.SPRINT.READ,
  'sprints:edit': PF.SPRINT.SPRINT.UPDATE,

  'versions:view': PF.VERSION.VERSION.READ,
  'versions:release': PF.VERSION.VERSION.RELEASE,
  'versions:edit': PF.VERSION.VERSION.UPDATE,

  'settings:manage': PF.SETTING.PROJECT_SETTING.UPDATE,

  'roadmaps:view': PF.ROADMAP.ROADMAP.READ,
  'roadmaps:edit': PF.ROADMAP.ROADMAP.UPDATE,

  'testManagement:view': PF.TEST_MANAGEMENT.SUITE.READ,
  'testManagement:edit': PF.TEST_MANAGEMENT.SUITE.UPDATE,
};

/** Customer portal role permissions (colon-era) */
export const LEGACY_CUSTOMER_COLON_TO_DOT: Record<string, string> = {
  'requests:create': CF.LEGACY.REQUEST.CREATE,
  'requests:view_own': CF.LEGACY.REQUEST.VIEW_OWN,
  'requests:view_all': CF.LEGACY.REQUEST.VIEW_ALL,
  'requests:approve': CF.LEGACY.REQUEST.APPROVE,
  'team:view': CF.LEGACY.TEAM.VIEW,
  'team:invite': CF.LEGACY.TEAM.INVITE,
  'team:manage': CF.LEGACY.TEAM.MANAGE,
  'roles:manage': CF.LEGACY.ROLE_MANAGE,
  'projects:view': CF.LEGACY.PROJECT_VIEW,
  'contracts:view': CF.CONTRACT.CONTRACT.VIEW,
  'contracts:request': CF.CONTRACT.CONTRACT.REQUEST,
  'invoices:view': CF.INVOICE.INVOICE.VIEW,
  'invoices:pay': CF.INVOICE.INVOICE.PAY,
  // Quotations and requirement sign-off in the portal, so a customer admin can give them to a non-admin (AUT-301).
  'quotes:view': CF.QUOTE.QUOTE.LIST,
  'quotes:respond': CF.QUOTE.QUOTE.RESPOND,
  'requirements:view': CF.REQUIREMENT.REQUIREMENT.LIST,
  'requirements:approve': CF.REQUIREMENT.REQUIREMENT.APPROVE,
};

/** A customer code that acts on something also lets the customer see it (AUT-301). */
const CUSTOMER_COLON_ALSO_GRANTS: Record<string, string[]> = {
  'quotes:respond': [CF.QUOTE.QUOTE.LIST],
  'requirements:approve': [CF.REQUIREMENT.REQUIREMENT.LIST],
  'contracts:request': [CF.CONTRACT.CONTRACT.VIEW],
  'invoices:pay': [CF.INVOICE.INVOICE.VIEW],
};

function expandCustomerCode(p: string): string[] {
  const dot = LEGACY_CUSTOMER_COLON_TO_DOT[p];
  return [dot, ...(CUSTOMER_COLON_ALSO_GRANTS[p] ?? [])];
}

/**
 * Permissions that only make sense together. Writing to a comment thread you can't read leaves the
 * user posting blind (and the issue page showing no comments), so any comment action implies reading —
 * and likewise for every other project resource (see sameResourceViewRules).
 * `issue.issue.comment` is the older "comment on issue" code and implies creating comments.
 */
const VIEW_VERBS = new Set(['read', 'list', 'view']);

/**
 * The same rule for every project resource: any action on it (create, update, delete, submit, manage…) implies
 * seeing it. Without this, a designation that lets members log work or submit estimates, but has no matching
 * read, leaves them unable to see what they just did (the issue page and AI assistants get a 403).
 */
function sameResourceViewRules(): Array<{ ifAny: string[]; grant: string[] }> {
  const byResource = new Map<string, { view: string[]; act: string[] }>();
  for (const code of ALL_PROJECT_PERMISSIONS as string[]) {
    const dot = code.lastIndexOf('.');
    if (dot <= 0) continue;
    const entry = byResource.get(code.slice(0, dot)) ?? { view: [], act: [] };
    (VIEW_VERBS.has(code.slice(dot + 1)) ? entry.view : entry.act).push(code);
    byResource.set(code.slice(0, dot), entry);
  }
  return [...byResource.values()].filter((r) => r.view.length && r.act.length).map((r) => ({ ifAny: r.act, grant: r.view }));
}

const IMPLIED_PERMISSIONS: Array<{ ifAny: string[]; grant: string[] }> = [
  { ifAny: [PF.ISSUE.ISSUE.COMMENT], grant: [PF.ISSUE.COMMENT.CREATE] },
  {
    ifAny: [PF.ISSUE.ISSUE.COMMENT, PF.ISSUE.COMMENT.CREATE, PF.ISSUE.COMMENT.UPDATE, PF.ISSUE.COMMENT.DELETE, PF.ISSUE.COMMENT.LIST],
    grant: [PF.ISSUE.COMMENT.READ, PF.ISSUE.COMMENT.LIST],
  },
  ...sameResourceViewRules(),
];

/**
 * Rights a colon-era code carried that later became separate permissions. Before 2026-06 comments had no
 * permission of their own: whoever could view an issue could read its comments, and whoever could edit it could
 * comment. When comment permissions were introduced, roles still on these codes (and members whose access comes
 * from such a role) silently lost comments, because each code translated only to its one dot-notation twin.
 */
const LEGACY_COLON_ALSO_GRANTS: Record<string, string[]> = {
  'issues:view': [PF.ISSUE.COMMENT.READ, PF.ISSUE.COMMENT.LIST],
  'issues:edit': [PF.ISSUE.COMMENT.CREATE],
};

/** A permission code in dot notation, plus anything a colon-era code also granted. */
function expandLegacyCode(p: string): string[] {
  const dot = LEGACY_COLON_TO_DOT[p] ?? p;
  const extra = LEGACY_COLON_ALSO_GRANTS[p];
  return extra ? [dot, ...extra] : [dot];
}

/** One reason someone holds a permission (AUT-98), e.g. their role, an access rule or a project designation. */
export interface PermissionSource {
  kind:
    | 'role'
    | 'inherited_role'
    | 'access_rule'
    | 'exception'
    | 'administrator'
    | 'everyone'
    | 'designation'
    | 'project_role'
    | 'project_full_access'
    | 'see_all_projects';
  /** Tells two sources of one kind apart: role, rule and role, granted code… */
  id?: string;
  label: string;
  /** Set when the source doesn't list this permission itself, but others that include it. */
  because?: string[];
}

/**
 * Permissions with where each one comes from. Every permission check is worked out on this map and then reads only
 * its keys, so an explanation can't disagree with what is enforced. A code may have no sources (not traced).
 */
export type HeldPermissions = Map<string, PermissionSource[]>;

/** Add a permission and its sources; a source that lists the permission itself wins over one that only implies it. */
export function holdPermission(held: HeldPermissions, code: string, sources: readonly PermissionSource[] = []): void {
  const list = held.get(code) ?? [];
  if (!held.has(code)) held.set(code, list);
  for (const s of sources) {
    const i = list.findIndex((x) => x.kind === s.kind && x.id === s.id);
    if (i < 0) list.push(s);
    else if (list[i].because) list[i] = s.because ? { ...s, because: [...new Set([...list[i].because!, ...s.because])] } : s;
  }
}

/** Codes without sources, for callers that only need to know what is held. */
export const untraced = (codes: readonly string[]): HeldPermissions => new Map(codes.map((c) => [c, []]));

const implied = (sources: readonly PermissionSource[], by: string) => sources.map((s) => ({ ...s, because: s.because ?? [by] }));

/** Codes in dot notation, plus everything they include. */
export function expandHeldPermissions(raw: HeldPermissions): HeldPermissions {
  const held: HeldPermissions = new Map();
  for (const [code, sources] of raw) {
    const [dot, ...also] = expandLegacyCode(code);
    holdPermission(held, dot, sources);
    for (const extra of also) holdPermission(held, extra, implied(sources, dot));
  }
  for (const rule of IMPLIED_PERMISSIONS) {
    const by = rule.ifAny.filter((p) => held.has(p)).map((p) => [p, [...held.get(p)!]] as const);
    if (!by.length) continue;
    for (const grant of rule.grant) {
      holdPermission(held, grant);
      for (const [code, sources] of by) if (code !== grant) holdPermission(held, grant, implied(sources, code));
    }
  }
  return held;
}

export function mapLegacyProjectOrGlobalPermissions(perms: string[]): string[] {
  return [...expandHeldPermissions(untraced(perms)).keys()];
}

/**
 * A customer user's permissions: their role's, plus the codes staff granted them, minus the ones staff revoked
 * (AUT-301). Overrides are stored as the codes the role editors show, so they are translated like the role's.
 */
export function effectiveCustomerPermissions(rolePerms: string[], overrides?: { granted?: string[]; revoked?: string[] } | null): string[] {
  const held = mapLegacyCustomerPermissions([...rolePerms, ...(overrides?.granted ?? [])]);
  const revoked = new Set((overrides?.revoked ?? []).flatMap((p) => [p, LEGACY_CUSTOMER_COLON_TO_DOT[p] ?? LEGACY_COLON_TO_DOT[p] ?? p]));
  return held.filter((p) => !revoked.has(p));
}

export function mapLegacyCustomerPermissions(perms: string[]): string[] {
  return [...new Set(perms.flatMap((p) => (LEGACY_CUSTOMER_COLON_TO_DOT[p] ? expandCustomerCode(p) : [LEGACY_COLON_TO_DOT[p] ?? p])))];
}

/** Normalize one code to dot (taskflow/project or customer legacy). */
export function permissionToDot(p: string): string {
  return LEGACY_COLON_TO_DOT[p] ?? LEGACY_CUSTOMER_COLON_TO_DOT[p] ?? p;
}

/** True if the user holds the required permission (dot or legacy colon on either side).
 *  Supports wildcard suffix: "project.*" matches any "project.xxx" permission. */
export function userHasPermission(userPerms: string[], required: string): boolean {
  const needed = permissionToDot(required);
  return userPerms.some((p) => {
    // Same precedence as permissionToDot: staff codes first, then customer-portal codes.
    const granted = !LEGACY_COLON_TO_DOT[p] && LEGACY_CUSTOMER_COLON_TO_DOT[p] ? expandCustomerCode(p) : expandLegacyCode(p);
    return granted.some((dot) => {
      if (dot === needed) return true;
      // Wildcard: "foo.bar.*" matches any permission that starts with "foo.bar."
      return dot.endsWith('.*') && needed.startsWith(dot.slice(0, -1));
    });
  });
}
