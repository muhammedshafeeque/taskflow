/** What the signals of one workspace share while the radar is worked out, each loaded at most once. */
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { convert, ratesToUsd } from '../crm/targets/salesTargets.service';
import { CustomerOrg } from '../customer-portal/customer-org/customerOrg.model';
import { localToday } from '../hrms/attendanceDay';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { Issue } from '../issues/issue.model';
import { Project, type IProjectStatus } from '../projects/project.model';
import { getClosedStatusNamesFromStatuses } from '../projects/statusClassification';
import type { Oid, RiskRef } from './radar.registry';

type ProjectRow = { _id: Oid; name: string; key: string; lead?: Oid; crmAccountId?: Oid | null; statuses?: IProjectStatus[]; createdAt: Date };
type WorkRow = { _id: Oid; project: Oid; status: string; dueDate?: Date | null; milestone?: Oid | null; sprint?: Oid | null; timeEstimateMinutes?: number; projectId: string; closed: boolean };
type AccountRow = { _id: Oid; name: string; type?: string; ownerId?: Oid; customerOrgId?: Oid; projectIds?: Oid[]; createdAt: Date };

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  // Awaited inside, so a database query is kept as its result: a query object can only run once.
  return () => (p ??= (async () => await load())());
}

export class RadarContext {
  readonly today: Date;
  constructor(
    readonly orgOid: Oid,
    readonly now = new Date()
  ) {
    this.today = localToday(now);
  }

  /** Projects still running. */
  projects = once(() => Project.find({ taskflowOrganizationId: this.orgOid, archived: { $ne: true } }).select('name key lead crmAccountId statuses createdAt').lean<ProjectRow[]>());

  /** Their work, without parents: those only sum up what is under them. */
  issues = once(async (): Promise<WorkRow[]> => {
    const projects = await this.projects();
    const closed = new Map(projects.map((p) => [String(p._id), new Set(getClosedStatusNamesFromStatuses(p.statuses))]));
    const rows = await Issue.find({ project: { $in: projects.map((p) => p._id) } }).select('project status dueDate milestone sprint parent timeEstimateMinutes').lean<Array<Omit<WorkRow, 'projectId' | 'closed'> & { parent?: Oid | null }>>();
    const parents = new Set(rows.filter((i) => i.parent).map((i) => String(i.parent)));
    return rows
      .filter((i) => !parents.has(String(i._id)))
      .map((i) => ({ ...i, projectId: String(i.project), closed: closed.get(String(i.project))?.has(String(i.status)) ?? false }));
  });

  accounts = once(() => CrmAccount.find({ taskflowOrganizationId: this.orgOid }).select('name type ownerId customerOrgId projectIds createdAt').lean<AccountRow[]>());
  customers = once(() => CustomerOrg.find({ taskflowOrganizationId: this.orgOid }).select('name crmAccountId').lean());

  /** People who work here now. */
  employees = once(() =>
    HrmsEmployee.find({ taskflowOrganizationId: this.orgOid, archivedAt: null, status: { $ne: 'terminated' } })
      .select('name userId department managerId status joinedDate probationEndDate annualCtc')
      .lean()
  );

  private customerIndex = once(async () => {
    const [accounts, customers] = await Promise.all([this.accounts(), this.customers()]);
    const known = new Set(accounts.map((a) => String(a._id)));
    const byCustomer = new Map<string, string>();
    for (const c of customers) if (c.crmAccountId && known.has(String(c.crmAccountId))) byCustomer.set(String(c._id), String(c.crmAccountId));
    for (const a of accounts) if (a.customerOrgId) byCustomer.set(String(a.customerOrgId), String(a._id));
    return { known, byCustomer, customers: new Set(customers.map((c) => String(c._id))) };
  });

  /** One dot per customer: its CRM account, or the customer organisation when it has none. */
  async customerRef(row: { accountId?: unknown; customerOrgId?: unknown }): Promise<RiskRef | null> {
    const { known, byCustomer, customers } = await this.customerIndex();
    if (row.accountId && known.has(String(row.accountId))) return { type: 'account', id: String(row.accountId) };
    if (!row.customerOrgId) return null;
    const org = String(row.customerOrgId);
    const account = byCustomer.get(org);
    if (account) return { type: 'account', id: account };
    return customers.has(org) ? { type: 'customer', id: org } : null;
  }

  private rates = once(() => ratesToUsd(this.orgOid));
  baseCurrency = once(async () => (await CoreCompanySettings.findOne({ taskflowOrganizationId: this.orgOid }).select('baseCurrencyCode').lean())?.baseCurrencyCode || null);

  /** In the company's base currency; as it is when no base is set, null when the exchange rate is missing. */
  async inBase(amount: number, currency?: string | null): Promise<number | null> {
    const base = await this.baseCurrency();
    return base && currency ? convert(amount, currency, base, await this.rates()) : amount;
  }
  async money(amount: number, currency?: string | null): Promise<string> {
    return `${currency ?? (await this.baseCurrency()) ?? ''} ${Math.round(amount).toLocaleString('en')}`.trim();
  }
}
