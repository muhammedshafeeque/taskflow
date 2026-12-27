/**
 * What a leaver holds besides day-to-day work (AUT-100): company assets and licence seats, seats in approval chains
 * and requests waiting for them, projects they lead, and doc spaces they own.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { hasProjectFullAccess } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { ApprovalPolicy, ApprovalRequest } from '../approvals/approval.models';
import { Asset } from '../assets/models/asset.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { isPlatformAdmin, type GrantActor } from '../auth/grantGuard';
import { DocSpace } from '../docs/models/docSpace.model';
import { AccountsSettings } from '../ledger/ledger.models';
import { ProcurementSettings } from '../procurement/models/procurementSettings.model';
import { Project } from '../projects/project.model';
import { update as updateProject } from '../projects/projects.service';

type Oid = mongoose.Types.ObjectId;
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;

export const HOLDING_KINDS = ['approvalSeats', 'projectsLed', 'docSpaces', 'licences', 'assets'] as const;
export type HoldingKind = (typeof HOLDING_KINDS)[number];

/** Taking one of these over brings rights with it, so nobody hands them to themselves without those rights. */
const MAY_TAKE: Partial<Record<HoldingKind, { can: (permissions: string[]) => boolean; what: string }>> = {
  approvalSeats: { can: (p) => userHasPermission(p, T.APPROVALS.POLICY.MANAGE), what: 'approval seats' },
  projectsLed: { can: hasProjectFullAccess, what: 'projects' },
  docSpaces: { can: (p) => userHasPermission(p, T.DOCS.ADMIN), what: 'doc spaces' },
};

/** The kinds this person may not take over for themselves. */
export function kindsNotForSelf(actor: GrantActor, to: Oid): HoldingKind[] {
  if (String(to) !== actor.id || isPlatformAdmin(actor)) return [];
  return HOLDING_KINDS.filter((k) => MAY_TAKE[k] && !MAY_TAKE[k]!.can(actor.permissions));
}
export const refuseSelf = (kinds: HoldingKind[]) =>
  new ApiError(403, `You cannot take over ${kinds.map((k) => MAY_TAKE[k]!.what).join(' or ')} yourself. Choose someone else, or ask an administrator.`);

const filters = (org: Oid, user: Oid) => {
  const o = { taskflowOrganizationId: org };
  return {
    policies: { ...o, $or: [{ 'steps.userIds': user }, { fallbackUserIds: user }] },
    // Waiting for them now, or naming them in a step still to come.
    requests: {
      ...o,
      status: 'pending' as const,
      $or: [{ currentApproverIds: user }, { steps: { $elemMatch: { status: { $in: ['waiting', 'pending'] as const }, userIds: user } } }],
    },
    purchases: { ...o, secondApproverIds: user },
    expenses: { ...o, 'expenseApproval.secondApproverIds': user },
    projectsLed: { ...o, lead: user, archived: { $ne: true } },
    docSpaces: { ...o, createdBy: user, archived: { $ne: true } },
    licences: { ...o, assignedUserIds: user, status: { $ne: 'cancelled' as const } },
    assets: { ...o, assignedUserId: user, status: { $nin: ['retired', 'disposed'] as Array<'retired' | 'disposed'> } },
  };
};

export interface HeldItems {
  assetList: Array<{ _id: string; name: string; assetTag: string; category: string }>;
  licenceList: Array<{ _id: string; name: string }>;
}

export async function countHoldings(org: Oid, user: Oid): Promise<Record<HoldingKind, number> & HeldItems> {
  const f = filters(org, user);
  const [policies, requests, purchases, expenses, projectsLed, docSpaces, licences, assets] = await Promise.all([
    ApprovalPolicy.countDocuments(f.policies),
    ApprovalRequest.countDocuments(f.requests),
    ProcurementSettings.countDocuments(f.purchases),
    AccountsSettings.countDocuments(f.expenses),
    Project.countDocuments(f.projectsLed),
    DocSpace.countDocuments(f.docSpaces),
    AssetLicense.find(f.licences).select('name').sort({ name: 1 }).lean(),
    Asset.find(f.assets).select('name assetTag category').sort({ name: 1 }).lean(),
  ]);
  return {
    approvalSeats: policies + requests + purchases + expenses,
    projectsLed,
    docSpaces,
    licences: licences.length,
    assets: assets.length,
    assetList: assets.map((a) => ({ _id: String(a._id), name: a.name, assetTag: a.assetTag, category: a.category })),
    licenceList: licences.map((l) => ({ _id: String(l._id), name: l.name })),
  };
}

/** The list with one person swapped for another, without naming anyone twice. */
function swap(ids: Oid[], from: Oid, to: Oid): Oid[] {
  if (!ids.some((id) => from.equals(id))) return ids;
  return [...new Set(ids.map((id) => (from.equals(id) ? String(to) : String(id))))].map((id) => new mongoose.Types.ObjectId(id));
}

async function moveApprovalSeats(org: Oid, from: Oid, to: Oid): Promise<number> {
  const f = filters(org, from);
  let moved = 0;
  for (const policy of await ApprovalPolicy.find(f.policies)) {
    for (const step of policy.steps) if (step.userIds) step.userIds = swap(step.userIds, from, to);
    policy.fallbackUserIds = swap(policy.fallbackUserIds, from, to);
    await policy.save();
    moved++;
  }
  // Nobody approves their own request, or the same request twice: those stay for someone else.
  for (const req of await ApprovalRequest.find({ ...f.requests, requestedBy: { $ne: to }, 'steps.decidedBy': { $ne: to }, 'steps.onBehalfOf': { $ne: to } })) {
    for (const step of req.steps) {
      if (step.status !== 'waiting' && step.status !== 'pending') continue;
      if (step.userIds) step.userIds = swap(step.userIds, from, to);
      step.approverIds = swap(step.approverIds, from, to);
    }
    req.currentApproverIds = swap(req.currentApproverIds, from, to);
    try {
      await req.save();
      moved++;
    } catch (err) {
      // Decided at the same moment: it is counted again in what remains.
      if (!(err instanceof mongoose.Error.VersionError)) throw err;
    }
  }
  for (const doc of await ProcurementSettings.find(f.purchases)) {
    doc.secondApproverIds = swap(doc.secondApproverIds, from, to);
    await doc.save();
    moved++;
  }
  for (const doc of await AccountsSettings.find(f.expenses).select('expenseApproval.secondApproverIds').lean()) {
    const ids = (doc.expenseApproval?.secondApproverIds ?? []) as Oid[];
    await AccountsSettings.updateOne({ _id: doc._id }, { $set: { 'expenseApproval.secondApproverIds': swap(ids, from, to) } });
    moved++;
  }
  return moved;
}

export async function moveHolding(kind: HoldingKind, org: Oid, from: Oid, to: Oid, actorId: string): Promise<number> {
  const f = filters(org, from);
  if (kind === 'approvalSeats') return moveApprovalSeats(org, from, to);
  if (kind === 'projectsLed') {
    const projects = await Project.find(f.projectsLed).select('_id').lean();
    // The same path as changing the lead in project settings, so both people's project access follows.
    for (const p of projects) await updateProject(String(p._id), { lead: String(to) } as never, String(org), actorId);
    return projects.length;
  }
  if (kind === 'docSpaces') {
    const spaces = await DocSpace.find(f.docSpaces);
    for (const s of spaces) {
      s.createdBy = to;
      s.members = [...s.members.filter((m) => !from.equals(m.user) && !to.equals(m.user)), { user: to, role: 'admin' }];
      await s.save();
    }
    return spaces.length;
  }
  const by = mongoose.isValidObjectId(actorId) ? new mongoose.Types.ObjectId(actorId) : undefined;
  if (kind === 'licences') {
    // Seats used follow the people holding one (AUT-204), and both moves are kept in the seat history.
    const res = await AssetLicense.updateMany(f.licences, [
      {
        $set: {
          seatHistory: {
            $concatArrays: [
              { $ifNull: ['$seatHistory', []] },
              [{ action: 'released', userId: from, at: '$$NOW', ...(by ? { by } : {}), note: 'Handed over on exit' }],
              { $cond: [{ $in: [to, '$assignedUserIds'] }, [], [{ action: 'assigned', userId: to, at: '$$NOW', ...(by ? { by } : {}), note: 'Handed over on exit' }]] },
            ],
          },
          assignedUserIds: { $setUnion: [{ $setDifference: ['$assignedUserIds', [from]] }, [to]] },
        },
      },
      { $set: { seatsUsed: { $size: '$assignedUserIds' } } },
    ]);
    return res.modifiedCount;
  }
  // A transfer in each asset's history (AUT-205), so who had it before stays known.
  const res = await Asset.updateMany(f.assets, [
    {
      $set: {
        assignedUserId: to,
        status: { $cond: [{ $eq: ['$status', 'in_repair'] }, 'in_repair', 'assigned'] },
        history: {
          $concatArrays: [
            { $ifNull: ['$history', []] },
            [{ action: 'transferred', fromUserId: from, toUserId: to, status: { $cond: [{ $eq: ['$status', 'in_repair'] }, 'in_repair', 'assigned'] }, at: '$$NOW', ...(by ? { by } : {}), note: 'Handed over on exit' }],
          ],
        },
      },
    },
  ]);
  return res.modifiedCount;
}

/** Assets back in stock (one in repair stays in repair) and licence seats freed. */
export async function returnHoldings(org: Oid, from: Oid, input: { assetIds: Oid[]; licenceIds: Oid[] }, actorId?: string) {
  const f = filters(org, from);
  const by = actorId && mongoose.isValidObjectId(actorId) ? new mongoose.Types.ObjectId(actorId) : undefined;
  const [assets, licences] = await Promise.all([
    input.assetIds.length
      ? Asset.updateMany({ ...f.assets, _id: { $in: input.assetIds } }, [
          { $set: { status: { $cond: [{ $eq: ['$status', 'in_repair'] }, 'in_repair', 'in_stock'] } } },
          // A check-in in each asset's history (AUT-205).
          { $set: { history: { $concatArrays: [{ $ifNull: ['$history', []] }, [{ action: 'checked_in', fromUserId: from, status: '$status', at: '$$NOW', ...(by ? { by } : {}), note: 'Returned on exit' }]] } } },
          { $unset: 'assignedUserId' },
        ])
      : null,
    input.licenceIds.length
      ? AssetLicense.updateMany({ ...f.licences, _id: { $in: input.licenceIds } }, [
          {
            $set: {
              assignedUserIds: { $setDifference: ['$assignedUserIds', [from]] },
              seatHistory: { $concatArrays: [{ $ifNull: ['$seatHistory', []] }, [{ action: 'released', userId: from, at: '$$NOW', ...(by ? { by } : {}), note: 'Returned on exit' }]] },
            },
          },
          { $set: { seatsUsed: { $size: '$assignedUserIds' } } },
        ])
      : null,
  ]);
  return { assets: assets?.modifiedCount ?? 0, licences: licences?.modifiedCount ?? 0 };
}

/** Names of the company assets someone still has, for "assets returned" checklist tasks. */
export async function assetsStillHeld(org: Oid, user: Oid): Promise<string[]> {
  return (await Asset.find(filters(org, user).assets).select('name assetTag').lean()).map((a) => `${a.name} (${a.assetTag})`);
}
