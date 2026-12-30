import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as contractsService from '../crm/contracts/contracts.service';
import * as slaService from '../service-desk/sla.service';
import * as signing from '../crm/contracts/contractSigning.service';
import * as amendments from '../crm/contracts/contractAmendments.service';
import * as amendmentSigning from '../crm/contracts/amendmentSigning.service';
import { contractedValueReport } from '../crm/contracts/contractedValue';
import * as billing from '../crm/contracts/contractBilling.service';
import * as obligations from '../crm/contracts/contractObligations.service';
import * as review from '../crm/contracts/contractReview.service';
import { aiActor } from '../ai/ai.guards';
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

/** Contracted value per customer by month, per currency (AUT-297). */
export async function contractedValue(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  const q = req.query as { from?: string; to?: string };
  const data = await contractedValueReport(ws(req), await contractAccessFor(req as never), { from: q.from, to: q.to });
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
  const data = await slaService.createSlaPolicy(ws(req), req.body, uid(req));
  res.status(201).json({ success: true, data });
}

export async function updateSla(req: Request & { user?: AuthPayload }, res: Response) {
  const data = await slaService.updateSlaPolicy(req.params.id, ws(req), req.body, uid(req));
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

export async function sendAmendmentForSignature(req: StaffReq, res: Response) {
  await manageable(req, 'send an amendment for signature');
  await amendmentSigning.sendAmendmentForSignature(req.params.id, req.params.amendmentId, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

export async function remindAmendmentSigner(req: StaffReq, res: Response) {
  await manageable(req, 'send a reminder');
  await amendmentSigning.remindAmendmentSigner(req.params.id, req.params.amendmentId, ws(req), actor(req));
  await reply(req, res);
}

export async function cancelAmendmentSignature(req: StaffReq, res: Response) {
  await manageable(req, 'cancel the signature request');
  await amendmentSigning.cancelAmendmentSignature(req.params.id, req.params.amendmentId, ws(req), req.body ?? {}, actor(req));
  await reply(req, res);
}

export async function countersignAmendment(req: StaffReq, res: Response) {
  await manageable(req, 'counter-sign an amendment');
  await amendmentSigning.countersignAmendment(req.params.id, req.params.amendmentId, ws(req), req.body ?? {}, actor(req));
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

export async function setHoursSources(req: Request & { user?: AuthPayload }, res: Response) {
  await assertFullEdit(req);
  const data = await billing.setHoursSources(req.params.id, ws(req), (req.body ?? {}) as Record<string, unknown>, uid(req));
  res.json({ success: true, data });
}

// ── Obligations and SLA credits (AUT-143) ────────────────────────────────

async function assertRead(req: Request & { user?: AuthPayload }) {
  uid(req);
  await contractsService.findContractFor(req.params.id, ws(req), await contractAccessFor(req as never));
}

async function assertManage(req: Request & { user?: AuthPayload }, what: string) {
  const access = await contractAccessFor(req as never);
  assertCanFullyUpdate(access, await contractsService.findContractFor(req.params.id, ws(req), access), what);
}

/** Sends the contract's current terms to the approval chain before activating or sending it (AUT-302). */
export async function submitForApproval(req: Request & { user?: AuthPayload }, res: Response) {
  const access = await contractAccessFor(req as never);
  const c = await contractsService.findContractFor(req.params.id, ws(req), access);
  assertCanFullyUpdate(access, c, 'submit the contract for approval');
  const { submitContractForApproval } = await import('../crm/contracts/contractApproval');
  res.json({ success: true, data: await submitContractForApproval(String(ws(req)), c as never, uid(req)) });
}

export async function getObligations(req: Request & { user?: AuthPayload }, res: Response) {
  await assertRead(req);
  res.json({ success: true, data: await obligations.obligationsFor(req.params.id, ws(req)) });
}

export async function setObligations(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'change the obligations');
  res.json({ success: true, data: await obligations.setObligations(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function markObligationDone(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'tick off an obligation');
  res.json({ success: true, data: await obligations.markObligationDone(req.params.id, ws(req), req.params.obligationId, req.body ?? {}, uid(req)) });
}

export async function setSlaCreditRules(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'change the SLA credit rules');
  res.json({ success: true, data: await obligations.setSlaCreditRules(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function getSlaReport(req: Request & { user?: AuthPayload }, res: Response) {
  await assertRead(req);
  const month = typeof req.query.month === 'string' ? req.query.month : undefined;
  res.json({ success: true, data: await obligations.slaReportFor(req.params.id, ws(req), month) });
}

export async function recordSlaCredit(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'record a service credit');
  res.json({ success: true, data: await obligations.recordSlaCredit(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}

export async function applySlaCredit(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'give a service credit');
  const data = await obligations.applySlaCredit(req.params.id, ws(req), req.params.creditId, req.body ?? {}, { id: uid(req), permissions: req.user?.permissions ?? [] });
  res.json({ success: true, data });
}

export async function waiveSlaCredit(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'waive a service credit');
  res.json({ success: true, data: await obligations.waiveSlaCredit(req.params.id, ws(req), req.params.creditId, req.body ?? {}, uid(req)) });
}

// ── AI contract review (AUT-144) ─────────────────────────────────────────

export async function getPlaybook(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await review.getPlaybook(ws(req)) });
}

export async function savePlaybook(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await review.savePlaybook(ws(req), req.body ?? {}, uid(req)) });
}

export async function listReviews(req: Request & { user?: AuthPayload }, res: Response) {
  await assertRead(req);
  res.json({ success: true, data: await review.listReviews(req.params.id, ws(req)) });
}

export async function reviewDocument(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'review the agreement');
  res.status(201).json({ success: true, data: await review.reviewDocument(aiActor(req), req.params.id, req.body ?? {}) });
}

export async function applyReviewTerms(req: Request & { user?: AuthPayload }, res: Response) {
  await assertManage(req, 'put the reviewed terms into the contract');
  res.json({ success: true, data: await review.applyTerms(aiActor(req), req.params.id, req.params.reviewId, req.body ?? {}) });
}
