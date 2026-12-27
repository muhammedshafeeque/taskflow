/**
 * Budget check for purchase orders (AUT-201). A PO on a project is checked against the project's money budget
 * (AUT-126); a PO with a department is checked against that department's budget for the year in procurement
 * settings. What counts as spent is every other PO on the same project or department that has gone for approval or
 * further and isn't cancelled, so a draft never uses up a budget. A budget in another currency than the PO isn't
 * compared, and says so.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { Project } from '../projects/project.model';
import { baseCurrencyFor } from '../ledger/ledger.service';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { ProcurementSettings } from './models/procurementSettings.model';

type Oid = mongoose.Types.ObjectId;
const r2 = (n: number) => Math.round(n * 100) / 100;
const COMMITTED = ['pending_approval', 'approved', 'ordered', 'partially_received', 'received'];

export interface BudgetLine {
  kind: 'project' | 'department';
  name: string;
  budget: number;
  currency: string;
  /** Other POs already counted against it. */
  committed: number;
  /** What is left before this PO. */
  remainingBefore: number;
  /** What is left once this PO counts too; negative means over. */
  remainingAfter: number;
  over: boolean;
  /** Set when the budget is in another currency and so wasn't compared. */
  notCompared?: string;
}

export interface BudgetCheck {
  lines: BudgetLine[];
  over: boolean;
  action: 'warn' | 'block';
  message?: string;
}

type PoLike = { _id?: unknown; total?: number; currency?: string; projectId?: unknown; department?: string | null; createdAt?: Date };

async function committedSum(orgOid: Oid, match: Record<string, unknown>, excludeId: unknown, currency: string): Promise<number> {
  const rows = await PurchaseOrder.aggregate<{ total: number }>([
    {
      $match: {
        taskflowOrganizationId: orgOid,
        status: { $in: COMMITTED },
        currency,
        ...match,
        ...(excludeId && mongoose.isValidObjectId(String(excludeId)) ? { _id: { $ne: new mongoose.Types.ObjectId(String(excludeId)) } } : {}),
      },
    },
    { $group: { _id: null, total: { $sum: '$total' } } },
  ]);
  return r2(rows[0]?.total ?? 0);
}

/** How a PO stands against its project and department budgets. */
export async function checkPoBudget(orgOid: Oid, po: PoLike): Promise<BudgetCheck> {
  const settings = await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('budgetAction departmentBudgets').lean();
  const action: 'warn' | 'block' = settings?.budgetAction === 'block' ? 'block' : 'warn';
  const currency = String(po.currency ?? 'USD').toUpperCase();
  const amount = r2(Number(po.total ?? 0));
  const lines: BudgetLine[] = [];

  const projectId = po.projectId && typeof po.projectId === 'object' && '_id' in (po.projectId as object) ? (po.projectId as { _id: unknown })._id : po.projectId;
  if (projectId && mongoose.isValidObjectId(String(projectId))) {
    const project = await Project.findOne({ _id: projectId, taskflowOrganizationId: orgOid }).select('name budgetAmount budgetCurrency').lean();
    if (project && project.budgetAmount != null) {
      const budgetCurrency = String(project.budgetCurrency || (await baseCurrencyFor(orgOid)) || 'USD').toUpperCase();
      const name = String(project.name ?? 'Project');
      if (budgetCurrency !== currency) {
        lines.push({ kind: 'project', name, budget: project.budgetAmount, currency: budgetCurrency, committed: 0, remainingBefore: project.budgetAmount, remainingAfter: project.budgetAmount, over: false, notCompared: `The project budget is in ${budgetCurrency} and this PO is in ${currency}` });
      } else {
        const committed = await committedSum(orgOid, { projectId: project._id }, po._id, currency);
        const before = r2(project.budgetAmount - committed);
        lines.push({ kind: 'project', name, budget: project.budgetAmount, currency, committed, remainingBefore: before, remainingAfter: r2(before - amount), over: before - amount < -0.005 });
      }
    }
  }

  const department = String(po.department ?? '').trim();
  if (department) {
    const year = (po.createdAt ? new Date(po.createdAt) : new Date()).getUTCFullYear();
    const budget = (settings?.departmentBudgets ?? []).find((b) => b.department.toLowerCase() === department.toLowerCase() && b.year === year);
    if (budget) {
      const name = `${budget.department} ${year}`;
      if (budget.currency !== currency) {
        lines.push({ kind: 'department', name, budget: budget.amount, currency: budget.currency, committed: 0, remainingBefore: budget.amount, remainingAfter: budget.amount, over: false, notCompared: `The department budget is in ${budget.currency} and this PO is in ${currency}` });
      } else {
        const from = new Date(Date.UTC(year, 0, 1));
        const to = new Date(Date.UTC(year + 1, 0, 1));
        const committed = await committedSum(
          orgOid,
          { department: new RegExp(`^${department.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), createdAt: { $gte: from, $lt: to } },
          po._id,
          currency
        );
        const before = r2(budget.amount - committed);
        lines.push({ kind: 'department', name, budget: budget.amount, currency, committed, remainingBefore: before, remainingAfter: r2(before - amount), over: before - amount < -0.005 });
      }
    }
  }

  const overLines = lines.filter((l) => l.over);
  const message = overLines.length
    ? overLines.map((l) => `${l.kind === 'project' ? 'Project' : 'Department'} ${l.name} goes over budget by ${l.currency} ${(-l.remainingAfter).toFixed(2)}`).join('; ')
    : undefined;
  return { lines, over: overLines.length > 0, action, ...(message ? { message } : {}) };
}

/**
 * Check before a PO goes for approval or is approved: with "block" an over-budget PO is refused; with "warn" it goes
 * ahead and the warning is kept on the PO.
 */
export async function enforcePoBudget(orgOid: Oid, po: PoLike & { set?: (k: string, v: unknown) => void; budgetWarning?: string }): Promise<BudgetCheck> {
  const check = await checkPoBudget(orgOid, po);
  if (check.over && check.action === 'block') throw new ApiError(400, `${check.message}. Ask for more budget or lower the order`);
  return check;
}

/** Budget checks for many POs at once, for the list. */
export async function budgetsForPos(orgOid: Oid, pos: PoLike[]): Promise<Map<string, BudgetCheck>> {
  const out = new Map<string, BudgetCheck>();
  for (const po of pos) {
    if (!po.projectId && !po.department) continue;
    out.set(String(po._id), await checkPoBudget(orgOid, po));
  }
  return out;
}
