/**
 * AUT-358: support mailboxes that sign in with Microsoft 365 or Google instead of a password. Many companies switch
 * off password sign-in for IMAP and SMTP, so the admin signs in once in Service desk settings; we keep the refresh
 * token encrypted, get a fresh access token before each check or send, and use XOAUTH2 with imapflow and nodemailer.
 * The app registrations are the ones used for signing in to the app (AZURE_AD_CLIENT_ID / GOOGLE_CLIENT_ID); each
 * needs the callback below added as a redirect URI, and the mail permissions allowed.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { encryptSecret, decryptSecret } from '../../utils/secretCrypto';
import { logAudit } from '../auditLogs/logAudit';
import { putOneTime, takeOneTime } from '../auth/authOneTime.model';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { SupportMailbox, type ISupportMailbox } from './models/supportMailbox.model';

export type MailProvider = 'microsoft' | 'google';
export const MAIL_PROVIDERS: MailProvider[] = ['microsoft', 'google'];
const STATE_TTL_MS = 10 * 60 * 1000;
const LABEL: Record<MailProvider, string> = { microsoft: 'Microsoft 365', google: 'Google' };

function provider(p: MailProvider) {
  if (p === 'microsoft') {
    return {
      clientId: env.azureAdClientId,
      clientSecret: env.azureAdClientSecret,
      authorize: env.msTokenEndpoint.replace(/\/token$/, '/authorize'),
      token: env.msTokenEndpoint,
      scope: 'openid email offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
      imap: { host: 'outlook.office365.com', port: 993, secure: true },
      smtp: { host: 'smtp.office365.com', port: 587, secure: false },
      extra: { prompt: 'select_account' } as Record<string, string>,
    };
  }
  return {
    clientId: env.googleClientId,
    clientSecret: env.googleClientSecret,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scope: 'openid email https://mail.google.com/',
    imap: { host: 'imap.gmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
    // Google gives a refresh token only with offline access, and again only when asked to show consent.
    extra: { access_type: 'offline', prompt: 'consent' } as Record<string, string>,
  };
}

export const mailboxOAuthCallback = (p: MailProvider) => `${env.apiPublicUrl}/api/service/mailboxes/oauth/${p}/callback`;
const isProvider = (p: unknown): p is MailProvider => MAIL_PROVIDERS.includes(p as MailProvider);

/** Which sign-ins this server can offer: the app registration has to be set. */
export function mailboxOAuthProviders(): Array<{ provider: MailProvider; label: string; available: boolean }> {
  return MAIL_PROVIDERS.map((p) => ({ provider: p, label: LABEL[p], available: Boolean(provider(p).clientId && provider(p).clientSecret) }));
}

/** The address to send the admin to. `mailboxId` signs an existing mailbox in; without it a new one is made. */
export async function startMailboxOAuth(workspaceId: string | null | undefined, userId: string, p: unknown, mailboxId?: string): Promise<string> {
  const orgId = requireWorkspaceId(workspaceId);
  if (!isProvider(p)) throw new ApiError(400, 'Choose Microsoft or Google');
  const cfg = provider(p);
  if (!cfg.clientId || !cfg.clientSecret) throw new ApiError(400, `${LABEL[p]} sign-in is not set up on this server`);
  if (mailboxId && !(await SupportMailbox.exists({ _id: mongoose.isValidObjectId(mailboxId) ? mailboxId : null, taskflowOrganizationId: toOrgOid(orgId) }))) {
    throw new ApiError(404, 'Mailbox not found');
  }
  const state = crypto.randomBytes(24).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  await putOneTime('mailbox_oauth_state', state, { orgId, userId, provider: p, mailboxId: mailboxId ?? null, verifier }, STATE_TTL_MS);
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: mailboxOAuthCallback(p),
    scope: cfg.scope,
    state,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...cfg.extra,
  });
  return `${cfg.authorize}?${q.toString()}`;
}

type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string };

async function tokenCall(p: MailProvider, body: Record<string, string>): Promise<TokenReply> {
  const cfg = provider(p);
  const res = await fetch(cfg.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...body }).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenReply;
  if (!res.ok || json.error) return { error: json.error || `http_${res.status}`, error_description: json.error_description };
  return json;
}

/** The id token came straight from the provider over TLS in the code exchange, so its claims are read, not re-verified. */
function emailOf(idToken?: string): string {
  try {
    const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    return String(claims.email || claims.preferred_username || claims.upn || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

/** Finish the sign-in: make the mailbox or switch it to the account. Returns where to send the browser. */
export async function finishMailboxOAuth(p: unknown, code: unknown, state: unknown): Promise<{ ok: boolean; message: string; mailboxId?: string }> {
  const data = await takeOneTime('mailbox_oauth_state', String(state ?? ''));
  if (!data || !isProvider(p) || data.provider !== p) return { ok: false, message: 'The sign-in link expired. Start again from Service desk settings.' };
  if (!code) return { ok: false, message: `${LABEL[p]} sign-in was cancelled.` };
  const reply = await tokenCall(p, { grant_type: 'authorization_code', code: String(code), redirect_uri: mailboxOAuthCallback(p), code_verifier: String(data.verifier) });
  if (reply.error) return { ok: false, message: `${LABEL[p]} refused the sign-in: ${reply.error_description || reply.error}` };
  if (!reply.refresh_token) return { ok: false, message: `${LABEL[p]} gave no lasting access. Sign in again and allow access to mail.` };
  const account = emailOf(reply.id_token);
  if (!account) return { ok: false, message: `${LABEL[p]} did not say which account signed in.` };
  const org = toOrgOid(String(data.orgId));
  const cfg = provider(p);

  let doc = data.mailboxId ? await SupportMailbox.findOne({ _id: data.mailboxId, taskflowOrganizationId: org }) : null;
  if (data.mailboxId && !doc) return { ok: false, message: 'That mailbox was removed.' };
  // Google opens only the account's own mailbox; Microsoft can open a shared mailbox the account has full access to.
  if (doc && p === 'google' && doc.address !== account) return { ok: false, message: `Sign in with ${doc.address} to connect that mailbox. You signed in as ${account}.` };
  if (!doc) {
    const taken = await SupportMailbox.findOne({ address: account }).select('taskflowOrganizationId').lean();
    if (taken && String(taken.taskflowOrganizationId) !== String(org)) return { ok: false, message: 'That address is already set up as a support mailbox' };
    doc = taken ? await SupportMailbox.findById(taken._id) : new SupportMailbox({ taskflowOrganizationId: org, createdBy: data.userId, name: account, address: account });
  }
  doc!.set({
    authType: 'oauth',
    oauthProvider: p,
    oauthAccount: account,
    oauthRefreshEnc: encryptSecret(reply.refresh_token),
    imap: { ...cfg.imap, user: doc!.address },
    smtp: { ...cfg.smtp, user: doc!.address },
    passwordEnc: undefined,
    smtpPasswordEnc: undefined,
    pausedAt: null,
    failures: 0,
    lastError: null,
    updatedBy: new mongoose.Types.ObjectId(String(data.userId)),
  });
  await doc!.save();
  tokens.set(String(doc!._id), { token: String(reply.access_token), until: Date.now() + Math.max(60, Number(reply.expires_in) || 3600) * 1000 - 60_000 });
  logAudit({
    userId: String(data.userId),
    action: data.mailboxId ? 'service.mailbox.signed_in' : 'service.mailbox.create',
    resourceType: 'support_mailbox',
    resourceId: String(doc!._id),
    workspaceId: String(org),
    meta: { workspaceId: String(org), address: doc!.address, provider: p, account },
  });
  return { ok: true, message: `${doc!.address} is connected with ${LABEL[p]}.`, mailboxId: String(doc!._id) };
}

const tokens = new Map<string, { token: string; until: number }>();

export function forgetMailboxToken(id: unknown): void {
  tokens.delete(String(id));
}

/**
 * A current access token for an OAuth mailbox, refreshed when needed. A revoked or expired consent throws, so the
 * check that called this counts as failed and the mailbox pauses and tells the admins, as a wrong password does.
 */
export async function mailboxAccessToken(m: Pick<ISupportMailbox, '_id' | 'address'> & { oauthProvider?: MailProvider | null; oauthRefreshEnc?: string }): Promise<string> {
  const p = m.oauthProvider;
  if (!p || !isProvider(p)) throw new Error('This mailbox has no sign-in. Sign in again in Service desk settings.');
  const cached = tokens.get(String(m._id));
  if (cached && cached.until > Date.now()) return cached.token;
  let refresh = m.oauthRefreshEnc;
  if (!refresh) refresh = (await SupportMailbox.findById(m._id).select('+oauthRefreshEnc').lean())?.oauthRefreshEnc;
  let plain = '';
  try {
    plain = refresh ? decryptSecret(refresh) : '';
  } catch {
    plain = '';
  }
  const reply = plain ? await tokenCall(p, { grant_type: 'refresh_token', refresh_token: plain, scope: provider(p).scope }) : { error: 'no_token' };
  if (reply.error || !reply.access_token) {
    throw new Error(`${LABEL[p]} access for ${m.address} has expired or was taken back. Sign in again in Service desk settings.`);
  }
  // Microsoft may hand out a new refresh token; the old one keeps working for a while, but keep the newest.
  if (reply.refresh_token && reply.refresh_token !== plain) {
    await SupportMailbox.updateOne({ _id: m._id }, { $set: { oauthRefreshEnc: encryptSecret(reply.refresh_token) } });
  }
  tokens.set(String(m._id), { token: reply.access_token, until: Date.now() + Math.max(60, Number(reply.expires_in) || 3600) * 1000 - 60_000 });
  return reply.access_token;
}
