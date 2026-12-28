import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../../config/env';
import { apiLink } from '../../../config/links';
import { ApiError } from '../../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../../utils/secretCrypto';
import { logAudit } from '../../auditLogs/logAudit';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { PaymentAccount, type IPaymentAccount, type PaymentProviderId } from './paymentAccount.model';
import { PROVIDERS, type ProviderCreds } from './providers';

/**
 * AUT-249: the payment account a workspace takes payments into. Set up in Billing by whoever holds
 * billing.payments.manage; secrets are kept encrypted and never shown again, nor written to the audit log.
 */
export const PAYMENTS_MANAGE = TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING.PAYMENTS.MANAGE;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

export type ResolvedAccount = {
  /** Null for the bridge from the server's own keys. */
  accountId: mongoose.Types.ObjectId | null;
  workspaceId: string;
  provider: PaymentProviderId;
  mode: 'test' | 'live';
  creds: ProviderCreds;
  source: 'app' | 'env';
};

const decrypt = (v?: string) => {
  if (!v) return undefined;
  try {
    return decryptSecret(v);
  } catch {
    return undefined;
  }
};

function resolve(a: IPaymentAccount): ResolvedAccount | null {
  const secret = decrypt(a.secretEnc);
  if (!secret) return null;
  return {
    accountId: a._id,
    workspaceId: String(a.taskflowOrganizationId),
    provider: a.provider,
    mode: a.mode,
    creds: { keyId: a.publicKey, secret, webhookSecret: decrypt(a.webhookSecretEnc) },
    source: 'app',
  };
}

/** The server's own keys, for the one workspace named in PAYMENTS_ENV_WORKSPACE_ID only. */
export function envAccount(workspaceId: unknown): ResolvedAccount | null {
  const e = env.paymentsEnv;
  if (!e.workspaceId || String(workspaceId) !== e.workspaceId) return null;
  if (e.provider === 'razorpay' && e.razorpayKeyId && e.razorpayKeySecret) {
    return { accountId: null, workspaceId: e.workspaceId, provider: 'razorpay', mode: 'live', creds: { keyId: e.razorpayKeyId, secret: e.razorpayKeySecret, webhookSecret: e.razorpayWebhookSecret || undefined }, source: 'env' };
  }
  if (e.provider === 'stripe' && e.stripeSecretKey) {
    return { accountId: null, workspaceId: e.workspaceId, provider: 'stripe', mode: 'live', creds: { secret: e.stripeSecretKey, webhookSecret: e.stripeWebhookSecret || undefined }, source: 'env' };
  }
  return null;
}

const withSecrets = '+secretEnc +webhookSecretEnc';

/** The account a workspace takes payments into now: its own, else the server bridge if it is the named workspace. */
export async function activeAccount(workspaceId: unknown): Promise<ResolvedAccount | null> {
  if (!workspaceId || !mongoose.Types.ObjectId.isValid(String(workspaceId))) return null;
  const a = await PaymentAccount.findOne({ taskflowOrganizationId: oid(workspaceId), active: true }).select(withSecrets).lean<IPaymentAccount>();
  return (a && resolve(a)) || envAccount(workspaceId);
}

/** The account that made a payment link, even when switched off since, so old links keep working. */
export async function accountById(id: unknown): Promise<ResolvedAccount | null> {
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
  const a = await PaymentAccount.findById(id).select(withSecrets).lean<IPaymentAccount>();
  return a ? resolve(a) : null;
}

/** The account a webhook address belongs to. */
export async function accountByWebhookId(webhookId: string): Promise<ResolvedAccount | null> {
  if (!/^[a-f0-9]{32}$/.test(webhookId)) return null;
  const a = await PaymentAccount.findOne({ webhookId }).select(withSecrets).lean<IPaymentAccount>();
  return a ? resolve(a) : null;
}

export async function paymentsStatus(workspaceId: unknown): Promise<{ enabled: boolean; provider: PaymentProviderId | null; mode?: 'test' | 'live' }> {
  const a = await activeAccount(workspaceId);
  return a ? { enabled: true, provider: a.provider, mode: a.mode } : { enabled: false, provider: null };
}

const webhookUrlOf = (webhookId: string) => apiLink(`/api/webhooks/payments/account/${webhookId}`);

/** What the settings page shows: never a secret, only whether one is saved. */
export async function describePaymentAccount(workspaceId: string, permissions: string[]) {
  const a = await PaymentAccount.findOne({ taskflowOrganizationId: oid(workspaceId), active: true }).select(withSecrets).lean<IPaymentAccount>();
  const bridge = envAccount(workspaceId);
  return {
    canChange: userHasPermission(permissions, PAYMENTS_MANAGE),
    account: a
      ? { provider: a.provider, mode: a.mode, publicKey: a.publicKey ?? '', hasSecret: Boolean(a.secretEnc), hasWebhookSecret: Boolean(a.webhookSecretEnc), webhookUrl: webhookUrlOf(a.webhookId), updatedAt: a.updatedAt }
      : null,
    /** The server's own keys are in use for this workspace until it saves its own account. */
    usingServerKeys: !a && Boolean(bridge),
  };
}

type Input = { provider?: unknown; mode?: unknown; publicKey?: unknown; secret?: unknown; webhookSecret?: unknown; active?: unknown };
const text = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * Save the workspace's account. A secret left empty keeps the saved one. Another provider starts a new account (the
 * old one is switched off and kept for its links), so it needs its keys. `active: false` stops online payments.
 */
export async function savePaymentAccount(workspaceId: string, userId: string, permissions: string[], input: Input) {
  if (!userHasPermission(permissions, PAYMENTS_MANAGE)) throw new ApiError(403, "You can't change the payment account");
  const org = oid(workspaceId);
  const current = await PaymentAccount.findOne({ taskflowOrganizationId: org, active: true }).select(withSecrets);
  if (input.active === false) {
    if (current) {
      current.active = false;
      current.updatedBy = oid(userId);
      await current.save();
      logAudit({ userId, action: 'billing.payments.disconnect', resourceType: 'payment_account', resourceId: String(current._id), meta: { workspaceId, provider: current.provider } });
    }
    return describePaymentAccount(workspaceId, permissions);
  }
  const provider = text(input.provider) as PaymentProviderId;
  if (!PROVIDERS[provider]) throw new ApiError(400, 'Choose Razorpay or Stripe');
  const mode = input.mode === 'live' ? 'live' : 'test';
  const publicKey = text(input.publicKey, 200);
  const secret = text(input.secret, 500);
  const webhookSecret = text(input.webhookSecret, 500);
  const sameProvider = current?.provider === provider;
  if (!sameProvider && !secret) throw new ApiError(400, `Enter the ${provider === 'razorpay' ? 'key secret' : 'secret key'}`);
  if (provider === 'razorpay' && !publicKey && !(sameProvider && current?.publicKey)) throw new ApiError(400, 'Enter the Razorpay key id');
  if (provider === 'stripe' && secret && !/^(sk|rk)_(test|live)_/.test(secret)) throw new ApiError(400, 'A Stripe secret key starts with sk_test_ or sk_live_');
  if (provider === 'stripe' && secret && (secret.includes('_live_') ? 'live' : 'test') !== mode) throw new ApiError(400, `That is a ${secret.includes('_live_') ? 'live' : 'test'} key, but the account is set to ${mode} mode`);

  const changed: string[] = [];
  let doc = current;
  if (!doc || !sameProvider) {
    if (current) {
      current.active = false;
      current.updatedBy = oid(userId);
      await current.save();
    }
    doc = new PaymentAccount({ taskflowOrganizationId: org, provider, webhookId: crypto.randomBytes(16).toString('hex'), active: true, createdBy: oid(userId) });
    changed.push('provider');
  }
  if (doc.mode !== mode) changed.push('mode');
  doc.mode = mode;
  if (publicKey && publicKey !== doc.publicKey) {
    doc.publicKey = publicKey;
    changed.push('publicKey');
  }
  if (secret) {
    doc.secretEnc = encryptSecret(secret);
    changed.push('secret');
  }
  if (webhookSecret) {
    doc.webhookSecretEnc = encryptSecret(webhookSecret);
    changed.push('webhookSecret');
  }
  doc.updatedBy = oid(userId);
  await doc.save();
  // Which fields changed, never their values.
  logAudit({ userId, action: 'billing.payments.update', resourceType: 'payment_account', resourceId: String(doc._id), meta: { workspaceId, provider, mode, changed } });
  return describePaymentAccount(workspaceId, permissions);
}

/** A harmless call to the provider with the saved keys. */
export async function testPaymentAccount(workspaceId: string, permissions: string[]) {
  if (!userHasPermission(permissions, PAYMENTS_MANAGE)) throw new ApiError(403, "You can't change the payment account");
  const a = await activeAccount(workspaceId);
  if (!a) throw new ApiError(400, 'No payment account is set up yet');
  await PROVIDERS[a.provider].test(a.creds);
  return { ok: true, provider: a.provider, mode: a.mode };
}
