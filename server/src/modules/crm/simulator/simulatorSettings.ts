import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmSimulatorSettings } from '../models/crmSimulatorSettings.model';
import { baseCurrencyOf } from '../../core/baseCurrency';

export interface SimulatorSettings {
  targetMarginPercent: number;
  minimumMarginPercent: number;
  approveBelowMinimum: boolean;
  contractorHourlyCost: number | null;
  contractorCurrency: string;
  reservationDays: number;
}

export async function getSimulatorSettings(workspaceId: string | null | undefined): Promise<SimulatorSettings> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await CrmSimulatorSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  return {
    targetMarginPercent: doc?.targetMarginPercent ?? 30,
    minimumMarginPercent: doc?.minimumMarginPercent ?? 15,
    approveBelowMinimum: doc?.approveBelowMinimum ?? false,
    contractorHourlyCost: doc?.contractorHourlyCost ?? null,
    // Saved settings keep their currency; a workspace that never set one uses its base currency (AUT-240).
    contractorCurrency: doc?.contractorCurrency || (await baseCurrencyOf(orgOid)),
    reservationDays: doc?.reservationDays ?? 14,
  };
}

function number(raw: unknown, label: string, min: number, max: number): number {
  const n = Number(raw);
  if (raw === '' || raw === null || !Number.isFinite(n) || n < min || n > max) throw new ApiError(400, `${label}: enter a number from ${min} to ${max}`);
  return Math.round(n * 100) / 100;
}

export async function saveSimulatorSettings(workspaceId: string | null | undefined, input: Record<string, unknown>, actorUserId: string): Promise<SimulatorSettings> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const $set: Record<string, unknown> = {};
  if (input.targetMarginPercent !== undefined) $set.targetMarginPercent = number(input.targetMarginPercent, 'Target margin', 0, 100);
  if (input.minimumMarginPercent !== undefined) $set.minimumMarginPercent = number(input.minimumMarginPercent, 'Minimum margin', 0, 100);
  if (input.reservationDays !== undefined) $set.reservationDays = Math.round(number(input.reservationDays, 'Days to keep a reserved team', 1, 180));
  if (input.approveBelowMinimum !== undefined) $set.approveBelowMinimum = Boolean(input.approveBelowMinimum);
  if (input.contractorHourlyCost !== undefined) {
    const empty = input.contractorHourlyCost === null || input.contractorHourlyCost === '';
    $set.contractorHourlyCost = empty ? null : number(input.contractorHourlyCost, 'Contractor cost per hour', 0, 1_000_000);
  }
  if (input.contractorCurrency !== undefined) {
    const code = String(input.contractorCurrency ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) throw new ApiError(400, 'Contractor currency: choose a currency');
    $set.contractorCurrency = code;
  }
  const next = { ...(await getSimulatorSettings(workspaceId)), ...$set } as SimulatorSettings;
  if (next.minimumMarginPercent > next.targetMarginPercent) throw new ApiError(400, 'The minimum margin cannot be above the target margin');
  await CrmSimulatorSettings.updateOne(
    { taskflowOrganizationId: orgOid },
    { $set: { ...$set, updatedBy: new mongoose.Types.ObjectId(actorUserId) }, $setOnInsert: { taskflowOrganizationId: orgOid } },
    { upsert: true }
  );
  logAudit({ userId: actorUserId, action: 'crm.simulator_settings.update', resourceType: 'crm_simulator_settings', resourceId: String(orgOid), meta: { fields: Object.keys($set) } });
  return getSimulatorSettings(workspaceId);
}
