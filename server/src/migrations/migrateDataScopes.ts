import mongoose from 'mongoose';
import { permissionToDot } from '../shared/constants/legacyPermissionMap';

const MARKER = 'data-scopes-v1';
const HR_ALL = 'taskflow.hr.scope.all';
const TIMESHEET_ALL = 'taskflow.timesheet.scope.all';
const TIMESHEET_APPROVE = 'taskflow.timesheet.approve';

/** Scope codes to add so a permission list keeps reaching everyone, as it did before scopes existed. */
export function scopesToKeep(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  const has = (code: string) => dots.includes(code);
  const add: string[] = [];
  const hr = dots.some((p) => p.startsWith('taskflow.hr.') && !p.startsWith('taskflow.hr.scope.'));
  if (hr && !has(HR_ALL) && !has('taskflow.hr.*')) add.push(HR_ALL);
  if (has(TIMESHEET_APPROVE) && !has(TIMESHEET_ALL) && !has('taskflow.timesheet.*')) add.push(TIMESHEET_ALL);
  return add;
}

/**
 * One-time: HR permissions and timesheet approval used to reach the whole workspace. Since data scopes, a role
 * reaches only as far as its scope codes say (none = own record). Existing roles, and people's extra permissions,
 * get "reach everyone" so nothing changes for them; administrators can narrow them in Auth → Roles.
 */
export async function migrateDataScopesIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = scopesToKeep((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = scopesToKeep((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] data scopes: ${roles} role(s) and ${users} user(s) keep reaching everyone`);
  return { roles, users };
}

const CRM_MARKER = 'crm-scopes-v1';
const CRM_ALL = 'taskflow.crm.scope.all';

/** CRM scope to add so a permission list keeps reaching every lead and deal, as it did before AUT-29. */
export function crmScopesToKeep(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes(CRM_ALL) || dots.includes('taskflow.crm.*') || dots.includes('taskflow.crm.scope.*')) return [];
  const touchesRecords = dots.some((p) => p.startsWith('taskflow.crm.lead.') || p.startsWith('taskflow.crm.deal.'));
  return touchesRecords ? [CRM_ALL] : [];
}

/**
 * One-time (AUT-29): lead and deal permissions used to reach every record in the workspace. Since CRM scopes,
 * they reach only the person's own leads and deals unless a scope code says more. Existing roles, and people's
 * extra permissions, get "reach everyone" so nothing changes; administrators narrow them in Auth → Roles.
 */
export async function migrateCrmScopesIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: CRM_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = crmScopesToKeep((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = crmScopesToKeep((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: CRM_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] CRM scopes: ${roles} role(s) and ${users} user(s) keep reaching every lead and deal`);
  return { roles, users };
}

const CONTRACT_SCOPE_MARKER = 'contract-scopes-v1';

/**
 * CRM scope to add so a permission list keeps reaching every contract, as before AUT-133. Only for lists with
 * contract rights, no lead or deal rights and no CRM scope code: there "everyone" changes nothing else. A list
 * that already limits leads and deals to a team keeps that limit, which now also applies to contracts.
 */
export function contractScopesToKeep(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.some((p) => p.startsWith('taskflow.crm.scope.') || p === 'taskflow.crm.*')) return [];
  if (dots.some((p) => p.startsWith('taskflow.crm.lead.') || p.startsWith('taskflow.crm.deal.'))) return [];
  const contracts = dots.some((p) => p.startsWith('taskflow.contracts.') || p.startsWith('taskflow.crm.contract.'));
  const onlySla = dots.filter((p) => p.startsWith('taskflow.contracts.') || p.startsWith('taskflow.crm.contract.')).every((p) => p.startsWith('taskflow.contracts.sla.'));
  return contracts && !onlySla ? [CRM_ALL] : [];
}

/**
 * One-time (AUT-133): contracts now follow CRM record scope. Roles and people with contract rights and no
 * lead, deal or scope rights get "reach everyone" so they keep seeing the contracts they saw before.
 */
export async function migrateContractScopesIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: CONTRACT_SCOPE_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = contractScopesToKeep((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = contractScopesToKeep((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: CONTRACT_SCOPE_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] contract scopes: ${roles} role(s) and ${users} user(s) keep reaching every contract`);
  return { roles, users };
}

const PAYROLL_MARKER = 'payroll-approve-v1';
const PAYROLL_MANAGE = 'taskflow.hr.payroll.manage';
const PAYROLL_APPROVE = 'taskflow.hr.payroll.approve';

/** Payroll approval to add so roles that ran payroll can still approve it (someone else's run). */
export function payrollApproveToKeep(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes(PAYROLL_APPROVE) || dots.includes('taskflow.hr.payroll.*') || dots.includes('taskflow.hr.*')) return [];
  return dots.includes(PAYROLL_MANAGE) ? [PAYROLL_APPROVE] : [];
}

/**
 * One-time (AUT-43): finalizing payroll used to need only payroll manage. Now it needs the new approve
 * permission and must be someone other than whoever prepared the run. Roles that managed payroll get the
 * approve permission so a second payroll person can approve; nobody can approve their own run either way.
 */
export async function migratePayrollApproveIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: PAYROLL_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = payrollApproveToKeep((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = payrollApproveToKeep((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: PAYROLL_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] payroll approve: ${roles} role(s) and ${users} user(s)`);
  return { roles, users };
}

const SHIFT_MARKER = 'shift-manage-v1';
const SHIFT_MANAGE = 'taskflow.hr.shift.manage';

/** Shift rights to add so roles that ran HR policy (weekends, holidays) can also run shifts. */
export function shiftManageToKeep(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes(SHIFT_MANAGE) || dots.includes('taskflow.hr.shift.*') || dots.includes('taskflow.hr.*')) return [];
  return dots.includes('taskflow.hr.policy.manage') ? [SHIFT_MANAGE] : [];
}

/**
 * One-time (AUT-56): shifts decide who works which day, which HR policy (company weekend) decided alone before.
 * Roles and users with HR policy rights get the new shift permission so they keep running working days.
 */
export async function migrateShiftManageIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: SHIFT_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = shiftManageToKeep((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = shiftManageToKeep((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: SHIFT_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] shift manage: ${roles} role(s) and ${users} user(s)`);
  return { roles, users };
}

/**
 * One-time (AUT-66): issue keys were unique across every workspace, so a project whose key another
 * workspace also used could not create issues once their numbers met (E11000 on key_1). Keys are now
 * unique per project: drop the old global unique index; the model builds { project, key } in its place.
 */
export async function migrateIssueKeyIndexIfNeeded(): Promise<{ dropped: boolean }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  const MARK = 'issue-key-per-project-v1';
  if (await done.findOne({ _id: MARK })) return { dropped: false };
  let dropped = false;
  const issues = db.collection('issues');
  const indexes = await issues.indexes().catch(() => [] as Array<{ name?: string; unique?: boolean; key?: Record<string, unknown> }>);
  const old = indexes.find((i) => i.unique && i.key && Object.keys(i.key).length === 1 && 'key' in i.key);
  if (old?.name) {
    await issues.dropIndex(old.name);
    dropped = true;
  }
  await issues.createIndex({ project: 1, key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
  await issues.createIndex({ key: 1 });
  await done.updateOne({ _id: MARK }, { $set: { at: new Date(), dropped } }, { upsert: true });
  if (dropped) console.log('[migrate] issue keys are now unique per project (dropped the global key index)');
  return { dropped };
}

const DOCUMENT_MARKER = 'employee-documents-v1';
const DOC_READ = 'taskflow.hr.document.read';
const DOC_MANAGE = 'taskflow.hr.document.manage';

/**
 * Document rights to add (AUT-63): whoever edits employee records may now keep their documents, and whoever only
 * reads them may see them. The sensitive-types right is never added here: it is granted on purpose in Roles.
 */
export function documentRightsToAdd(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes('taskflow.hr.*') || dots.includes('taskflow.hr.document.*')) return [];
  if (dots.includes('taskflow.hr.employee.update') || dots.includes('taskflow.hr.employee.*')) return [DOC_READ, DOC_MANAGE].filter((p) => !dots.includes(p));
  if (dots.includes('taskflow.hr.employee.read')) return dots.includes(DOC_READ) ? [] : [DOC_READ];
  return [];
}

/** One-time (AUT-63): give HR roles and users the new document rights that match what they do with employee records. */
export async function migrateEmployeeDocumentsIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: DOCUMENT_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = documentRightsToAdd((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = documentRightsToAdd((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: DOCUMENT_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] employee documents: ${roles} role(s) and ${users} user(s)`);
  return { roles, users };
}

const TRAINING_MARKER = 'hr-training-v1';

/** Training rights to add (AUT-64), matching what a role already does with employee records. */
export function trainingRightsToAdd(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes('taskflow.hr.*') || dots.includes('taskflow.hr.training.*')) return [];
  const read = 'taskflow.hr.training.read';
  const manage = 'taskflow.hr.training.manage';
  if (dots.includes('taskflow.hr.employee.update') || dots.includes('taskflow.hr.employee.*')) return [read, manage].filter((p) => !dots.includes(p));
  if (dots.includes('taskflow.hr.employee.read')) return dots.includes(read) ? [] : [read];
  return [];
}

/** One-time (AUT-64): HR roles and users get the new training rights that match their employee record rights. */
export async function migrateTrainingRightsIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: TRAINING_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = trainingRightsToAdd((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = trainingRightsToAdd((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: TRAINING_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] training: ${roles} role(s) and ${users} user(s)`);
  return { roles, users };
}

const CASES_MARKER = 'hr-cases-v1';

/**
 * Warning and grievance rights to add (AUT-65): roles that edit employee records record warnings and handle
 * grievances; roles that only read them see warnings.
 */
export function caseRightsToAdd(permissions: string[]): string[] {
  const dots = permissions.map(permissionToDot);
  if (dots.includes('taskflow.hr.*')) return [];
  const want: string[] = [];
  if (dots.includes('taskflow.hr.employee.update') || dots.includes('taskflow.hr.employee.*')) {
    want.push('taskflow.hr.discipline.read', 'taskflow.hr.discipline.manage', 'taskflow.hr.grievance.manage');
  } else if (dots.includes('taskflow.hr.employee.read')) want.push('taskflow.hr.discipline.read');
  return want.filter((p) => !dots.includes(p) && !dots.includes(p.replace(/\.[a-z]+$/, '.*')));
}

/** One-time (AUT-65): HR roles and users get warning and grievance rights matching their employee record rights. */
export async function migrateCaseRightsIfNeeded(): Promise<{ roles: number; users: number }> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: CASES_MARKER })) return { roles: 0, users: 0 };
  let roles = 0;
  let users = 0;
  for await (const r of db.collection('roles').find({}, { projection: { permissions: 1 } })) {
    const add = caseRightsToAdd((r.permissions as string[]) ?? []);
    if (add.length) {
      await db.collection('roles').updateOne({ _id: r._id }, { $addToSet: { permissions: { $each: add } } });
      roles++;
    }
  }
  for await (const u of db.collection('users').find({ 'permissionOverrides.granted.0': { $exists: true } }, { projection: { permissionOverrides: 1 } })) {
    const add = caseRightsToAdd((u.permissionOverrides?.granted as string[]) ?? []);
    if (add.length) {
      await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { 'permissionOverrides.granted': { $each: add } } });
      users++;
    }
  }
  await done.updateOne({ _id: CASES_MARKER }, { $set: { at: new Date(), roles, users } }, { upsert: true });
  if (roles || users) console.log(`[migrate] warnings and grievances: ${roles} role(s) and ${users} user(s)`);
  return { roles, users };
}
