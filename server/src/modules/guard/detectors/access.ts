import { permissionLabel } from '../../../shared/constants/permissionCatalog';
import { AccountExpense } from '../../accounts/models/accountExpense.model';
import { ApprovalRequest } from '../../approvals/approval.models';
import { AuditLog } from '../../auditLogs/auditLog.model';
import { currentExceptions } from '../../auth/permissionExceptions';
import { User } from '../../auth/user.model';
import { Role } from '../../roles/role.model';
import { money, ymd, type AuditRow, type GuardContext } from '../guard.context';
import { HOUR, registerDetector, type GuardFinding } from '../guard.registry';

/** Reading is not moving money; a wildcard that covers a money area is. */
export function isMoneyPermission(code: string, prefixes: string[]): boolean {
  if (code.endsWith('*')) {
    const stem = code.slice(0, -1);
    return prefixes.some((p) => p.startsWith(stem) || stem.startsWith(p));
  }
  return !/\.(read|list|view)$/.test(code) && prefixes.some((p) => code.startsWith(p));
}
const labels = (codes: string[]) => codes.map(permissionLabel).join(', ');
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
const span = (ms: number) => (ms < HOUR ? count(Math.max(1, Math.round(ms / 60_000)), 'minute') : count(Math.round((ms / HOUR) * 10) / 10, 'hour'));

type Change = { target: string; what: string; at: Date; audit: AuditRow };

/** What was handed out and taken back, as one list of "given" and one of "taken" for people's exceptions, people's roles and roles themselves. */
async function changes(ctx: GuardContext) {
  const rows = await ctx.audits(['user.permissions.update', 'user.exception.remove', 'user.access.update', 'role.update']);
  const members = await ctx.members();
  const given: Change[] = [];
  const taken: Change[] = [];
  for (const a of rows) {
    const meta = a.meta ?? {};
    const push = (list: Change[], kind: string, codes: string[]) => codes.forEach((what) => list.push({ target: `${kind}:${a.resourceId}`, what, at: a.createdAt, audit: a }));
    if (a.action === 'role.update') {
      push(given, 'role', meta.added ?? []);
      push(taken, 'role', meta.removed ?? []);
      continue;
    }
    if (!members.has(String(a.resourceId))) continue;
    if (a.action === 'user.permissions.update') {
      const now: string[] = meta.granted ?? [];
      const before: string[] = meta.previous?.granted ?? [];
      push(given, 'user', now.filter((p) => !before.includes(p)));
      push(taken, 'user', before.filter((p) => !now.includes(p)));
    } else if (a.action === 'user.exception.remove') {
      if (meta.before?.effect === 'grant') push(taken, 'user', [meta.before.permission]);
    } else {
      if (meta.roleId?.to) push(given, 'person-role', [String(meta.roleId.to)]);
      if (meta.roleId?.from) push(taken, 'person-role', [String(meta.roleId.from)]);
      // Being made an administrator, and not any more.
      if (meta.role?.to === 'admin') push(given, 'person-role', ['admin']);
      if (meta.role?.from === 'admin') push(taken, 'person-role', ['admin']);
      // A new role also clears the person's exceptions.
      push(taken, 'user', (meta.exceptions?.from ?? []).filter((e: { effect: string }) => e.effect === 'grant').map((e: { permission: string }) => e.permission));
    }
  }
  return { given, taken };
}

registerDetector({
  key: 'access_borrowed',
  area: 'access',
  module: 'auth',
  label: 'Access given and taken back quickly',
  description: 'A permission or role is given and taken away again within hours, by hand. Access that was given with an end date and simply ran out is not counted.',
  level: 'high',
  params: [{ key: 'hours', label: 'Within this many hours', default: 24, min: 1, max: 720 }],
  async collect(ctx, param) {
    const { given, taken } = await changes(ctx);
    const pairs = new Map<string, { on: Change; off: Change; codes: string[] }>();
    for (const on of given) {
      const off = taken.find((t) => t.target === on.target && t.what === on.what && t.at > on.at && +t.at - +on.at <= param('hours') * HOUR);
      if (!off) continue;
      const key = `${on.audit._id}:${on.target}`;
      const found = pairs.get(key);
      if (found) found.codes.push(on.what);
      else pairs.set(key, { on, off, codes: [on.what] });
    }
    if (!pairs.size) return [];
    const idOf = (c: Change) => c.target.slice(c.target.indexOf(':') + 1);
    const list = [...pairs];
    await ctx.learn(list.flatMap(([, p]) => [p.on.audit.user, p.off.audit.user, ...(p.on.target.startsWith('role:') ? [] : [idOf(p.on)])]));
    const roleIds = list.flatMap(([, p]) => (p.on.target.startsWith('role:') ? [idOf(p.on)] : p.on.target.startsWith('person-role:') ? p.codes : [])).filter((id) => /^[a-f0-9]{24}$/.test(id));
    const roles = new Map((await Role.find({ _id: { $in: roleIds } }).select('name').lean()).map((r) => [String(r._id), r.name]));
    return Promise.all(
      list.map(async ([key, { on, off, codes }]): Promise<GuardFinding> => {
        const isRole = on.target.startsWith('role:');
        const who = isRole ? `The role ${on.audit.meta?.name ?? roles.get(idOf(on)) ?? ''}`.trim() : ctx.name(idOf(on));
        const what = on.target.startsWith('person-role:') ? codes.map((c) => (c === 'admin' ? 'administrator rights' : `the role ${roles.get(c) ?? 'that was deleted'}`)).join(' and ') : labels(codes);
        // What the person did with it. For a role that may be many people, so the one who changed it.
        const user = isRole ? on.audit.user : idOf(on);
        const used = await AuditLog.find({ user, createdAt: { $gte: on.at, $lte: off.at }, _id: { $nin: [on.audit._id, off.audit._id] } }).sort({ createdAt: 1 }).limit(20).select('action createdAt').lean();
        return {
          key,
          summary: `${who} had ${what} for ${span(+off.at - +on.at)}`,
          people: [...(isRole ? [] : [idOf(on)]), on.audit.user, off.audit.user],
          level: codes.some((c) => isMoneyPermission(c, ctx.moneyPermissions)) ? 'high' : on.target.startsWith('person-role:') ? undefined : 'medium',
          evidence: [
            { ref: `given:${on.audit._id}`, text: `Given by ${ctx.name(on.audit.user)}${on.audit.meta?.reason ? `. Reason: ${on.audit.meta.reason}` : ''}`, link: isRole ? '/roles' : '/roles/exceptions', at: on.at },
            { ref: `taken:${off.audit._id}`, text: `Taken back by ${ctx.name(off.audit.user)}`, at: off.at },
            { ref: 'used', text: used.length ? `${used.length === 20 ? '20 or more recorded actions' : count(used.length, 'recorded action')} by ${ctx.name(user)} in between` : `Nothing recorded by ${ctx.name(user)} in between` },
          ],
          audit: [on.audit._id, ...used.map((u) => u._id), off.audit._id],
        };
      })
    );
  },
});

registerDetector({
  key: 'access_money_exception',
  area: 'access',
  module: 'auth',
  label: 'One person given money rights',
  description: 'A permission exception gives one person a right that moves money, outside their role.',
  level: 'medium',
  params: [],
  async collect(ctx) {
    const members = await ctx.members();
    const users = await User.find({ _id: { $in: [...members] }, 'permissionOverrides.granted.0': { $exists: true } }).select('name permissionOverrides').lean();
    const found = users.flatMap((u) => {
      const groups = new Map<string, ReturnType<typeof currentExceptions>>();
      for (const e of currentExceptions(u.permissionOverrides, ctx.now)) {
        if (e.effect !== 'grant' || !isMoneyPermission(e.permission, ctx.moneyPermissions) || (e.grantedAt && new Date(e.grantedAt) < ctx.since)) continue;
        const key = `${u._id}:${e.grantedAt ? +new Date(e.grantedAt) : 'old'}`;
        groups.set(key, [...(groups.get(key) ?? []), e]);
      }
      return [...groups].map(([key, list]) => ({ key, user: u, list }));
    });
    await ctx.learn(found.map((f) => f.list[0].grantedBy));
    const audits = found.length ? await ctx.audits(['user.permissions.update'], { resourceId: { $in: found.map((f) => String(f.user._id)) } }) : [];
    return found.map(({ key, user, list }) => ({
      key,
      summary: `${user.name} was given ${labels(list.map((e) => e.permission))}`,
      people: [user._id, ...list.map((e) => e.grantedBy)],
      evidence: list.map((e) => ({
        ref: `exception:${e.permission}`,
        text: `${permissionLabel(e.permission)}, ${e.grantedBy ? `by ${ctx.name(e.grantedBy)}` : 'giver not recorded'}, ${e.expiresAt ? `until ${ymd(e.expiresAt)}` : 'with no end date'}. Reason: ${e.reason}`,
        link: '/roles/exceptions',
        at: e.grantedAt ?? null,
      })),
      audit: audits.filter((a) => String(a.resourceId) === String(user._id) && list.some((e) => a.meta?.granted?.includes(e.permission) && !a.meta?.previous?.granted?.includes(e.permission))).map((a) => a._id),
    }));
  },
});

const SELF: Record<string, string> = {
  'hr.pay.change': 'changed their own pay',
  'hr.bank.add': 'added their own bank details',
  'hr.bank.update': 'changed their own bank details',
  'hr.bank.remove': 'removed their own bank details',
  'hr.job_change.request': 'proposed their own job change',
  'hr.job_change.approve': 'approved their own job change',
  'hr.job_change.apply': 'applied their own job change',
  'user.access.update': 'changed their own role or account',
  'user.permissions.update': 'changed their own permissions',
  'user.exception.remove': 'changed their own permission exception',
  'user.exception.review': 'reviewed their own permission exception',
};

registerDetector({
  key: 'access_own_record',
  area: 'access',
  module: 'auth',
  label: 'Acting on their own records',
  description: 'Someone changes their own pay, bank details, job or permissions, or approves something they asked for.',
  level: 'high',
  params: [],
  async collect(ctx) {
    const [rows, employees] = await Promise.all([ctx.audits(Object.keys(SELF)), ctx.employees()]);
    const own = rows.filter((a) => String(a.user) === (a.resourceType === 'employee' ? employees.get(String(a.resourceId))?.userId : String(a.resourceId)));
    const [expenses, requests] = await Promise.all([
      AccountExpense.find({ taskflowOrganizationId: ctx.orgOid, approvedAt: { $gte: ctx.since, $lte: ctx.now }, submittedBy: { $ne: null }, $expr: { $or: [{ $eq: ['$submittedBy', '$approvedBy'] }, { $eq: ['$submittedBy', '$firstApprovedBy'] }] } }).select('reference amount currency submittedBy approvedAt').lean(),
      ApprovalRequest.find({ taskflowOrganizationId: ctx.orgOid, completedAt: { $gte: ctx.since, $lte: ctx.now }, status: 'approved', $expr: { $in: ['$requestedBy', { $map: { input: '$steps', as: 's', in: '$$s.decidedBy' } }] } }).select('title requestedBy completedAt link').lean(),
    ]);
    await ctx.learn([...own.map((a) => a.user), ...expenses.map((e) => e.submittedBy), ...requests.map((r) => r.requestedBy)]);
    return [
      ...own.map((a) => ({
        key: String(a._id),
        summary: `${ctx.name(a.user)} ${SELF[a.action]}`,
        people: [a.user],
        evidence: [{ ref: `audit:${a._id}`, text: `${ctx.name(a.user)} ${SELF[a.action]}`, link: a.resourceType === 'employee' ? '/hrms/employees' : '/users', at: a.createdAt }],
        audit: [a._id],
      })),
      ...expenses.map((e) => ({
        key: `expense:${e._id}`,
        summary: `${ctx.name(e.submittedBy)} approved their own expense ${e.reference}`,
        people: [e.submittedBy],
        evidence: [{ ref: `expense:${e._id}`, text: `${e.reference}, ${money(e.amount, e.currency)}`, link: '/accounts/expenses', at: e.approvedAt }],
      })),
      ...requests.map((r) => ({
        key: `request:${r._id}`,
        summary: `${ctx.name(r.requestedBy)} approved something they asked for: ${r.title}`,
        people: [r.requestedBy],
        evidence: [{ ref: `request:${r._id}`, text: r.title, link: r.link, at: r.completedAt }],
      })),
    ];
  },
});
