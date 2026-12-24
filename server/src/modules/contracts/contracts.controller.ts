import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as contractsService from '../crm/contracts/contracts.service';
import * as slaService from '../service-desk/sla.service';
import * as signing from '../crm/contracts/contractSigning.service';
import * as amendments from '../crm/contracts/contractAmendments.service';
import * as billing from '../crm/contracts/contractBilling.service';
import { assertCanCreate, assertCanDelete, assertCanFullyUpdate, assertCanUpdate, contractAccessFor } from './contractAccess';

function ws(req: Request & { user?: AuthPayload; activeOrganizationId?: string }) {
  return req.activeOrganizationId;
}

function uid(req: Request & { user?: AuthPayload }) {
  const id = req.user?.id;
  if (!id) throw new ApiError(401, 'Unauthorized');
  return id;
}

export async function getDashboard(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await contractsService.getContractsHubDashboard(ws(req), await contractAccessFor(req as never));
  res.json({ success: true, data });
}

export async function list(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const q = req.query as { accountId?: string; kind?: string; status?: string; renewingWithinDays?: string };
  const data = await contractsService.listContracts(ws(req), {
    accountId: q.accountId,
    kind: q.kind,
    status: q.status,
    renewingWithinDays: q.renewingWithinDays ? Number(q.renewingWithinDays) : undefined,
  }, await contractAccessFor(req as never));
  res.json({ success: true, data });
}

export async function getById(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await contractsService.getContractById(req.params.id, ws(req), await contractAccessFor(req as never));
  res.json({ success: true, data });
}

export async function create(req: Request & { user?: AuthPayload }, res: Response) {
  assertCanCreate(await contractAccessFor(req as never), req.body?.kind);
  const data = await contractsService.createContract(ws(req), req.body, req.user?.id);
  res.status(201).json({ success: true, data });
}

export async function update(req: Request & { user?: AuthPayload }, res: Response) {
  const access = await contractAccessFor(req as never);
  assertCanUpdate(access, await contractsService.findContractFor(req.params.id, ws(req), access), req.body ?? {});
  const data = await contractsService.updateContract(req.params.id, ws(req), req.body, req.user?.id);
  res.json({ success: true, data });
}

export async function remove(req: Request & { user?: AuthPayload }, res: Response) {
  const access = await contractAccessFor(req as never);
  assertCanDelete(access, await contractsService.findContractFor(req.params.id, ws(req), access));
  const data = await contractsService.deleteContract(req.params.id, ws(req), req.user?.id);
  res.json({ success: true, data });
}

export async function burnDown(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const data = await contractsService.getContractBurnDown(req.params.id, ws(req), await contractAccessFor(req as never));
  res.json({ success: true, data });
}

export async function listSla(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  await slaService.ensureDefaultSla(ws(req));
  const data = await slaService.listSlaPolicies(ws(req));
  res.json({ success: true, data });
}

export async function createSla(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await slaService.createSlaPolicy(ws(req), req.body);
  res.status(201).json({ success: true, data });
}

export async function updateSla(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await slaService.updateSlaPolicy(req.params.id, ws(req), req.body);
  res.json({ success: true, data });
}

// ── Agreement documents and signing (AUT-137) ────────────────────────────────

type StaffReq = Request & { user?: AuthPayload & { name?: string } };

function actor(req: StaffReq) {
  return { id: uid(req), name: req.user?.name || req.user?.email || 'Staff', ip: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

/** Managing a contract's agreement needs full edit rights on its kind. */
async function manageable(req: StaffReq, what: string) {
  const access = await contractAccessFor(req as never);
  assertCanFullyUpdate(access, await contractsService.findContractFor(req.params.id, ws(req), access), what);
}

async function reply(req: StaffReq, res: Response, status = 200) {
  const data = await contractsService.getContractById(req.params.id, ws(req), await contractAccessFor(req as never));
  res.status(status).json({ success: true, data });
}

export async function getSettings(req: StaffReq, res: Response) {
  uid(req);
  res.json({ success: true, data: await signing.getContractSettings(ws(req)) });
}

export async function updateSettings(req: StaffReq, res: Response) {
  res.json({ success: true, data: await signing.updateContractSettings(ws(req), req.body ?? {}, uid(req)) });
}

export async function signatoryCandidates(req: StaffReq, res: Response) {
  await manageable(req, 'choose who signs');
  res.json({ success: true, data: await signing.signatoryCandidates(req.params.id, ws(req)) });
}

export async function addDocument(req: StaffReq, res: Response) {
  await manageable(req, 'upload its agreement');
  await signing.addDocumentVersion(req.params.id, ws(req), req.body ?? {}, uid(req));
  await reply(req, res, 201);
}

export async function setSignatories(req: StaffReq, res: Response) {
  await manageable(req, 'choose who signs');
  await signing.setSignatories(req.params.id, ws(req), req.body ?? {}, uid(req));
  await reply(req, res);
}

export async function sendForSignature(req: StaffReq, res: Response) {
  await manageable(req, 'send it for signature');
  await signing.sendForSignature(req.params.id, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

export async function remindSigner(req: StaffReq, res: Response) {
  await manageable(req, 'send a reminder');
  await signing.remindSigner(req.params.id, ws(req), actor(req));
  await reply(req, res);
}

export async function cancelSignature(req: StaffReq, res: Response) {
  await manageable(req, 'cancel the signature request');
  await signing.cancelSignature(req.params.id, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

export async function countersign(req: StaffReq, res: Response) {
  await manageable(req, 'counter-sign it');
  await signing.countersign(req.params.id, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

export async function signedOutside(req: StaffReq, res: Response) {
  await manageable(req, 'record it as signed');
  await signing.recordSignedOutside(req.params.id, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

// ── Amendments (AUT-138) ─────────────────────────────────────────────────────

export async function createAmendment(req: StaffReq, res: Response) {
  await manageable(req, 'amend it');
  await amendments.createAmendment(req.params.id, ws(req), req.body ?? {}, uid(req));
  await reply(req, res, 201);
}

export async function approveAmendment(req: StaffReq, res: Response) {
  await manageable(req, 'approve an amendment');
  await amendments.approveAmendment(req.params.id, req.params.amendmentId, ws(req), uid(req));
  await reply(req, res);
}

export async function cancelAmendment(req: StaffReq, res: Response) {
  await manageable(req, 'drop an amendment');
  await amendments.cancelAmendment(req.params.id, req.params.amendmentId, ws(req), req.body ?? {}, uid(req));
  await reply(req, res);
}

// ── Billing schedule (AUT-140) ─────────────────────────────────────────────

async function assertFullEdit(req: Request & { user?: AuthPayload }) {
  const access = await contractAccessFor(req as never);
  assertCanFullyUpdate(access, await contractsService.findContractFor(req.params.id, ws(req), access), 'change the billing schedule');
}

export async function generateBillingSchedule(req: Request & { user?: AuthPayload }, res: Response) {
  await assertFullEdit(req);
  const data = await billing.generateCycleSchedule(req.params.id, ws(req), uid(req));
  res.json({ success: true, data });
}

export async function setBillingSchedule(req: Request & { user?: AuthPayload }, res: Response) {
  await assertFullEdit(req);
  const data = await billing.setManualSchedule(req.params.id, ws(req), req.body?.rows, uid(req));
  res.json({ success: true, data });
}

export async function setOverageRate(req: Request & { user?: AuthPayload }, res: Response) {
  await assertFullEdit(req);
  const data = await billing.setOverageRate(req.params.id, ws(req), req.body?.overageRate, uid(req));
  res.json({ success: true, data });
}
