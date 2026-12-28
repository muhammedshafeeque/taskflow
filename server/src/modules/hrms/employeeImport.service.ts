/**
 * Employees from a CSV file (AUT-102): preview, then import.
 *
 * Every row is checked before anyone is created. A row with a problem is left out together with the people who
 * report to it, so nobody is added without their manager. The rest are created managers first, through
 * createEmployee, so codes, pay history, probation and access rules work as they do for one person.
 */
import { pickListOptions } from '../core/pickLists';
import { EMPLOYMENT_TYPE_LIST } from './hrmsPickLists';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../utils/ApiError';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { EMPLOYEE_IMPORT_COLUMNS, MAX_EMPLOYEE_IMPORT_ROWS } from '../../shared/employeeImport';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';
import { canAssignRole, isPlatformAdmin, type GrantActor } from '../auth/grantGuard';
import { roleTreePermissions } from '../auth/accessProfile';
import { User } from '../auth/user.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { updateTeam } from '../resources/teams.service';
import { Role } from '../roles/role.model';
import { countLicensedUsers, userLimit } from '../users/userSeats';
import { connectEmployee } from './accountLink';
import { reachOf, reaches, type Reach } from './dataScope';
import { skipPastCodes } from './employeeCode';
import { createEmployee } from './hrms.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeImport } from './models/hrmsEmployeeImport.model';
import { getHrSettings } from './policy.service';
import { payAccessFor } from './payAccess';

const P = TASK_FLOW_PERMISSIONS;
/** An import still "running" after this long was cut off, for example by a restart. */
const STALE_MS = 30 * 60_000;

type DateOrder = 'DMY' | 'MDY' | 'YMD';
export type EmployeeImportRow = {
  row: number;
  status: 'ready' | 'exists' | 'error';
  name: string;
  email: string;
  employeeCode: string;
  department: string;
  designation: string;
  level: string;
  employmentType: string;
  joinedDate: string;
  manager: string;
  annualCtc: number | null;
  currency: string;
  location: string;
  teams: string[];
  /** What happens about a sign-in account. */
  account: 'none' | 'invite' | 'join' | 'link';
  accountRole: string;
  problems: string[];
};
type Planned = EmployeeImportRow & {
  managerId?: string;
  managerRow?: Planned;
  roleId?: string;
  user?: { id: string; email: string; name: string };
  teamIds: string[];
};

const norm = (s: string) => s.trim().toLowerCase();
const headerKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** 2026-01-31, or 31/01/2026 in the chosen order, as YYYY-MM-DD; null when it is not a real date. */
export function importDate(value: string, order: DateOrder): string | null {
  const v = value.trim();
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(v);
  const other = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v);
  if (!iso && (!other || order === 'YMD')) return null;
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]] : order === 'MDY' ? [other![3], other![1], other![2]] : [other![3], other![2], other![1]];
  const day = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const at = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day || Number(y) < 1950 ? null : day;
}

/** 1200000, 1,200,000 or 12,00,000 (a comma only ever groups thousands); null when it is not an amount. */
export function importAmount(value: string): number | null {
  const v = value.replace(/\s/g, '');
  return /^(\d+|\d{1,3}(,\d{2,3})*,\d{3})(\.\d{1,2})?$/.test(v) ? Number(v.replace(/,/g, '')) : null;
}

function readFile(text: string) {
  if (!text.trim()) throw new ApiError(400, 'The file is empty');
  const first = text.split(/\r?\n/).find((l) => l.trim()) ?? '';
  // Semicolons separate team names, so they separate columns only when the headings use them.
  const delimiter = ['\t', ',', ';'].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  let records: Array<{ record: string[]; info: { lines: number } }>;
  try {
    records = parse(text, { delimiter, relax_column_count: true, skip_empty_lines: true, trim: true, bom: true, info: true }) as never;
  } catch {
    throw new ApiError(400, 'The file could not be read as CSV. Check for an unclosed quote.');
  }
  const head = records[0]?.record ?? [];
  const at = new Map<string, number>();
  const ignored: string[] = [];
  head.forEach((cell, i) => {
    const col = EMPLOYEE_IMPORT_COLUMNS.find((c) => [c.header, ...(c.aliases ?? [])].some((h) => headerKey(h) === headerKey(cell)));
    if (!col) return void (cell && ignored.push(cell));
    if (at.has(col.key)) throw new ApiError(400, `Two columns mean ${col.header}. Keep one.`);
    at.set(col.key, i);
  });
  const missing = EMPLOYEE_IMPORT_COLUMNS.filter((c) => c.required && !at.has(c.key)).map((c) => c.header);
  if (missing.length) throw new ApiError(400, `Missing column: ${missing.join(', ')}. The first line must hold the column names.`);
  const body = records.slice(1).filter((r) => r.record.some((c) => c));
  if (!body.length) throw new ApiError(400, 'The file has no people in it');
  if (body.length > MAX_EMPLOYEE_IMPORT_ROWS) throw new ApiError(400, `Up to ${MAX_EMPLOYEE_IMPORT_ROWS} people per file`);
  const rows = body.map((r) => ({ row: r.info.lines, get: (key: string) => (at.has(key) ? (r.record[at.get(key)!] ?? '').trim() : '') }));
  return { rows, ignored };
}

async function plan(orgId: string, text: string, order: DateOrder, actor: GrantActor, reach: Reach) {
  const orgOid = toOrgOid(orgId);
  const { rows: raw, ignored } = readFile(text);
  const can = (code: string) => isPlatformAdmin(actor) || userHasPermission(actor.permissions, code);
  const emails = [...new Set(raw.map((r) => norm(r.get('email'))).filter(Boolean))];
  const [staff, teams, roles, users, settings, company] = await Promise.all([
    HrmsEmployee.find({ taskflowOrganizationId: orgOid }).select('name email employeeCode department status archivedAt userId').lean(),
    ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name').lean(),
    Role.find().select('name').lean(),
    User.find({ email: { $in: emails } }).select('name email').lean(),
    getHrSettings(orgId) as Promise<{ levels?: string[] }>,
    CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('baseCurrencyCode').lean(),
  ]);
  const employmentTypes = await pickListOptions(orgOid, EMPLOYMENT_TYPE_LIST);
  const members = new Set((await OrganizationMember.find({ organization: orgOid, user: { $in: users.map((u) => u._id) }, status: 'active' }).distinct('user')).map(String));
  const userByEmail = new Map(users.map((u) => [norm(u.email), u]));
  const working = staff.filter((e) => e.status !== 'terminated' && !e.archivedAt);
  const count = (key: string) => {
    const n = new Map<string, number>();
    for (const r of raw) if (r.get(key)) n.set(norm(r.get(key)), (n.get(norm(r.get(key))) ?? 0) + 1);
    return n;
  };
  const emailCount = count('email');
  const codeCount = count('employeeCode');
  const knownDepartments = new Map<string, string>();
  for (const e of staff) if (e.department?.trim() && !knownDepartments.has(norm(e.department))) knownDepartments.set(norm(e.department), e.department.trim());
  const newDepartments = new Map<string, string>();
  const canSetPay = payAccessFor(actor.permissions).set;
  const rolePermissions = new Map<string, string[]>();

  const rows: Planned[] = [];
  for (const r of raw) {
    const problems: string[] = [];
    const p: Planned = {
      row: r.row, status: 'ready', name: r.get('name'), email: norm(r.get('email')), employeeCode: r.get('employeeCode'), department: r.get('department'),
      designation: r.get('designation'), level: r.get('level'), employmentType: 'full_time', joinedDate: '', manager: r.get('manager'), annualCtc: null,
      currency: '', location: r.get('location'), teams: [], account: 'none', accountRole: r.get('accountRole'), problems, teamIds: [],
    };
    rows.push(p);
    // Already here: skipped, so a corrected file can simply be sent again.
    const existing = p.email && staff.find((e) => norm(e.email ?? '') === p.email);
    if (existing) {
      p.status = 'exists';
      p.employeeCode = existing.employeeCode;
      problems.push(existing.archivedAt || existing.status === 'terminated' ? `Already in HR as ${existing.employeeCode}, who has left. Restore or update that record instead.` : `Already in HR as ${existing.employeeCode}`);
      continue;
    }
    if (!p.name) problems.push('No name');
    if (!p.email) problems.push('No email');
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) problems.push('Email is not valid');
    else if (emailCount.get(p.email)! > 1) problems.push('This email is in the file more than once');
    if (p.employeeCode) {
      if (codeCount.get(norm(p.employeeCode))! > 1) problems.push(`Employee code ${p.employeeCode} is in the file more than once`);
      const holder = staff.find((e) => norm(e.employeeCode) === norm(p.employeeCode));
      if (holder) problems.push(`Employee code ${p.employeeCode} is already in use`);
    }
    if (p.department) {
      const key = norm(p.department);
      if (!knownDepartments.has(key) && !newDepartments.has(key)) newDepartments.set(key, p.department);
      p.department = knownDepartments.get(key) ?? newDepartments.get(key)!;
    }
    if (p.level) {
      const level = (settings.levels ?? []).find((l) => norm(l) === norm(p.level));
      if (level) p.level = level;
      else problems.push(`Unknown level "${p.level}". Use one of: ${(settings.levels ?? []).join(', ')}`);
    }
    const type = r.get('employmentType');
    if (type) {
      // A key or a name of the workspace's employment types (AUT-246), only those switched on.
      const match = employmentTypes.find((t) => t.active && (headerKey(t.key) === headerKey(type) || headerKey(t.label) === headerKey(type)));
      if (match) p.employmentType = match.key;
      else problems.push(`Unknown employment type "${type}"`);
    }
    const joined = r.get('joinedDate');
    p.joinedDate = importDate(joined, order) ?? '';
    if (!p.joinedDate) problems.push(joined ? `Unreadable joining date "${joined}"` : 'No joining date');
    const pay = r.get('annualCtc');
    if (pay && !canSetPay) problems.push('You do not have permission to set pay');
    else if (pay) {
      p.annualCtc = importAmount(pay);
      if (p.annualCtc === null) problems.push(`Unreadable pay "${pay}"`);
    }
    p.currency = (r.get('currency') || company?.baseCurrencyCode || 'USD').toUpperCase();
    if (!/^[A-Z]{3}$/.test(p.currency)) problems.push(`Unknown currency "${p.currency}"`);

    for (const name of [...new Set(r.get('teams').split(/[;|]/).map((t) => t.trim()).filter(Boolean))]) {
      const team = teams.find((t) => norm(t.name) === norm(name));
      if (!team) problems.push(`Unknown team "${name}"`);
      else {
        p.teams.push(team.name);
        p.teamIds.push(String(team._id));
      }
    }
    if (p.teams.length && !can(P.TASKFLOW.RESOURCES.TEAM.MANAGE)) problems.push('You do not have permission to change teams');

    const user = userByEmail.get(p.email);
    if (user) p.user = { id: String(user._id), email: p.email, name: user.name };
    const isMember = Boolean(user && members.has(String(user._id)));
    if (isMember && (p.accountRole || p.teams.length)) {
      p.account = 'link';
      const holder = staff.find((e) => e.userId && String(e.userId) === p.user!.id);
      if (holder) problems.push(`The account for this email already belongs to ${holder.employeeCode}`);
      if (!can(P.TASKFLOW.HR.EMPLOYEE.UPDATE)) problems.push('Linking an account needs the employee update permission');
    } else if (p.accountRole) {
      p.account = user ? 'join' : 'invite';
      if (!can(P.AUTH.USER.CREATE) || !can(P.TASKFLOW.HR.EMPLOYEE.UPDATE)) problems.push('You do not have permission to invite people and link their account');
      else {
        const role = roles.find((x) => norm(x.name) === norm(p.accountRole));
        if (!role) problems.push(`Unknown role "${p.accountRole}"`);
        else {
          p.roleId = String(role._id);
          p.accountRole = role.name;
          if (!rolePermissions.has(p.roleId)) rolePermissions.set(p.roleId, await roleTreePermissions([role._id]));
          if (!canAssignRole(actor, rolePermissions.get(p.roleId)!)) problems.push(`You may not give out the role ${role.name}`);
        }
      }
    } else if (p.teams.length) problems.push('Teams need a sign-in account. Fill in Account role.');
  }

  // Managers: someone already in HR, or another row of the file, in any order.
  for (const p of rows) {
    if (p.status === 'exists') continue;
    const key = norm(p.manager);
    if (!key) {
      if (reach && !(p.department && reach.departments.includes(p.department))) p.problems.push('Give a manager you reach; your HR access covers only part of the company');
      continue;
    }
    const found = working.filter((e) => norm(e.email ?? '') === key || norm(e.employeeCode) === key);
    const inFile = rows.filter((x) => x.status !== 'exists' && (x.email === key || norm(x.employeeCode) === key));
    const left = staff.find((e) => norm(e.email ?? '') === key || norm(e.employeeCode) === key);
    if (found.length + inFile.length > 1) p.problems.push(`More than one person matches the manager "${p.manager}"`);
    else if (found[0]) {
      p.managerId = String(found[0]._id);
      if (!reaches(reach, p.managerId) && !(p.department && reach?.departments.includes(p.department))) p.problems.push('That manager is outside your HR access');
    } else if (inFile[0]) p.managerRow = inFile[0];
    else p.problems.push(left ? `The manager ${left.name} has left` : `Unknown manager "${p.manager}"`);
  }
  for (const p of rows) {
    const chain = [p];
    for (let up = p.managerRow; up; up = up.managerRow) {
      if (up === p) {
        p.problems.push(chain.length === 1 ? 'Someone cannot report to themselves' : `Managers go round in a circle: ${[...chain, p].map((x) => x.name || x.email).join(' → ')}`);
        break;
      }
      if (chain.includes(up)) break; // reports into a circle further up; caught below
      chain.push(up);
    }
  }

  // Seats: rows beyond the user limit are left out rather than added without the account they asked for.
  const limit = userLimit();
  let seats = limit === null ? Infinity : limit - (await countLicensedUsers());
  for (const p of rows) if (!p.problems.length && p.account === 'invite' && --seats < 0) p.problems.push('User limit reached, so this account cannot be created');

  // A problem carries down to everyone reporting to that row.
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of rows) {
      if (!p.problems.length && p.managerRow?.problems.length) {
        p.problems.push(`Their manager on row ${p.managerRow.row} cannot be imported`);
        changed = true;
      }
    }
  }
  for (const p of rows) if (p.status === 'ready' && p.problems.length) p.status = 'error';
  const usedNew = new Set(rows.filter((p) => p.status === 'ready').map((p) => norm(p.department)));
  return { rows, ignored, newDepartments: [...newDepartments].filter(([k]) => usedNew.has(k)).map(([, v]) => v) };
}

const publicRow = ({ managerId: _m, managerRow: _r, roleId: _i, user: _u, teamIds: _t, ...row }: Planned): EmployeeImportRow => row;
const summaryOf = (p: Awaited<ReturnType<typeof plan>>) => ({
  total: p.rows.length,
  ready: p.rows.filter((r) => r.status === 'ready').length,
  exists: p.rows.filter((r) => r.status === 'exists').length,
  errors: p.rows.filter((r) => r.status === 'error').length,
  invites: p.rows.filter((r) => r.status === 'ready' && (r.account === 'invite' || r.account === 'join')).length,
  ignoredColumns: p.ignored,
  newDepartments: p.newDepartments,
  rows: p.rows.map(publicRow),
});

type ImportInput = { csv?: unknown; dateOrder?: unknown; fileName?: unknown };
const orderOf = (v: unknown): DateOrder => (v === 'MDY' || v === 'YMD' ? v : 'DMY');
const messageOf = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong');

export async function previewEmployeeImport(workspaceId: string | null | undefined, input: ImportInput, actor: GrantActor, reach: Reach) {
  return summaryOf(await plan(requireWorkspaceId(workspaceId), String(input.csv ?? ''), orderOf(input.dateOrder), actor, reach));
}

export async function importEmployees(workspaceId: string | null | undefined, input: ImportInput, actor: GrantActor, reach: Reach) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const fileName = String(input.fileName ?? '').slice(0, 200);
  await HrmsEmployeeImport.updateMany({ taskflowOrganizationId: orgOid, status: 'running', createdAt: { $lt: new Date(Date.now() - STALE_MS) } }, { $set: { status: 'failed' } });
  const batch = await HrmsEmployeeImport.create({ taskflowOrganizationId: orgOid, fileName, importedBy: actor.id }).catch((err) => {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'Another employee import is running. Try again when it has finished.');
    throw err;
  });
  try {
    // Planned again here: people may have been added since the preview.
    const planned = await plan(orgId, String(input.csv ?? ''), orderOf(input.dateOrder), actor, reach);
    const ready = planned.rows.filter((r) => r.status === 'ready');
    if (!ready.length) throw new ApiError(400, 'No row can be imported. Check the preview for what to fix.');
    const problems: Array<{ row: number; name: string; reason: string; created: boolean }> = planned.rows
      .filter((r) => r.status === 'error')
      .map((r) => ({ row: r.row, name: r.name, reason: r.problems.join('; '), created: false }));
    const created = new Map<Planned, { id: string; code: string }>();
    const note = (p: Planned, reason: string) => problems.push({ row: p.row, name: p.name, reason, created: created.has(p) });

    await skipPastCodes(orgOid, ready.map((r) => r.employeeCode).filter(Boolean));
    const add = async (p: Planned) => {
      if (p.managerRow && !created.has(p.managerRow)) return note(p, `Their manager on row ${p.managerRow.row} was not added`);
      try {
        // With limited access, the people just added widen who can be a manager.
        const now = reach && created.size ? await reachOf(orgOid, actor.id, reach.level) : reach;
        const doc = (await createEmployee(
          orgId,
          {
            name: p.name, email: p.email, employeeCode: p.employeeCode, department: p.department || undefined, designation: p.designation || undefined,
            level: p.level, employmentType: p.employmentType, joinedDate: p.joinedDate, location: p.location || undefined, currency: p.currency,
            managerId: p.managerRow ? created.get(p.managerRow)!.id : p.managerId,
            ...(p.annualCtc !== null ? { annualCtc: p.annualCtc } : {}),
            payChangeReason: 'Employee import',
          },
          actor.permissions,
          actor,
          now
        )) as { _id: unknown; employeeCode: string };
        created.set(p, { id: String(doc._id), code: doc.employeeCode });
      } catch (err) {
        if (!(err instanceof ApiError)) console.error('[employee import] row failed', err);
        note(p, messageOf(err));
      }
    };
    // Managers before the people who report to them.
    const done = new Set<Planned>();
    const visit = async (p: Planned): Promise<void> => {
      if (done.has(p)) return;
      done.add(p);
      if (p.managerRow) await visit(p.managerRow);
      await add(p);
    };
    for (const p of ready) await visit(p);

    // Accounts. The person stays in HR if this part fails, and the result says what is left to do.
    const { invite } = await import('../users/users.service');
    const joining = new Map<string, Array<{ p: Planned; userId: string }>>();
    for (const [p, { id }] of created) {
      if (p.account === 'none') continue;
      try {
        let userId = p.user?.id;
        let linked;
        if (p.account === 'link') linked = await connectEmployee(orgId, p.user!, { mode: 'link', employeeId: id }, actor);
        else {
          const out = await invite({ name: p.name, email: p.email, roleId: p.roleId!, employee: { mode: 'link', employeeId: id } }, orgId, actor);
          userId = String((out.user as { _id: unknown })._id);
          linked = out.employee;
          if (!out.role.applied) note(p, out.role.message ?? 'They already had an account; its role was not changed');
        }
        if (linked.status === 'failed') note(p, `Account not linked: ${linked.message}`);
        for (const t of p.teamIds) joining.set(t, [...(joining.get(t) ?? []), { p, userId: userId! }]);
      } catch (err) {
        if (!(err instanceof ApiError)) console.error('[employee import] account failed', err);
        note(p, `No account: ${messageOf(err)}${p.teams.length ? `. Not added to ${p.teams.join(', ')}` : ''}`);
      }
    }
    for (const [teamId, people] of joining) {
      try {
        const team = await ResourceTeam.findById(teamId).select('memberIds').lean();
        await updateTeam(orgId, actor.id, teamId, { memberIds: [...new Set([...(team?.memberIds ?? []).map(String), ...people.map((x) => x.userId)])] }, actor);
      } catch (err) {
        for (const { p } of people) note(p, `Not added to ${p.teams[p.teamIds.indexOf(teamId)]}: ${messageOf(err)}`);
      }
    }

    problems.sort((a, b) => a.row - b.row);
    const totals = { rows: planned.rows.length, created: created.size, skipped: planned.rows.filter((r) => r.status === 'exists').length, failed: planned.rows.filter((r) => r.status === 'error').length + ready.length - created.size };
    await HrmsEmployeeImport.updateOne({ _id: batch._id }, { $set: { status: 'done', ...totals, problems } });
    logAudit({ userId: actor.id, action: 'hr.employee.import', resourceType: 'hr_employee_import', resourceId: String(batch._id), meta: { fileName, ...totals } });
    return { importId: String(batch._id), ...totals, problems, people: [...created].map(([p, c]) => ({ row: p.row, name: p.name, employeeCode: c.code })) };
  } catch (err) {
    await HrmsEmployeeImport.updateOne({ _id: batch._id }, { $set: { status: 'failed' } });
    throw err;
  }
}

export async function listEmployeeImports(workspaceId: string | null | undefined) {
  return HrmsEmployeeImport.find({ taskflowOrganizationId: toOrgOid(requireWorkspaceId(workspaceId)) }).populate('importedBy', 'name').sort({ createdAt: -1 }).limit(20).lean();
}
