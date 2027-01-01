import nodemailer from 'nodemailer';
import { env } from '../config/env';
import { PRODUCT_COLOR, PRODUCT_NAME } from '../config/brand';
import { PRODUCT_BRAND, type Brand } from '../modules/core/brand';

export type EmailAttachment = {
  filename: string;
  content: string;
  contentType?: string;
  encoding?: 'base64' | 'utf8';
};

// ── SMTP transport ────────────────────────────────────────────────────────────

let transporter: nodemailer.Transporter | null = null;

function getTransporter(): nodemailer.Transporter | null {
  if (transporter) return transporter;
  if (!env.smtpHost || !env.smtpPort) {
    console.warn('[email] SMTP not configured (SMTP_HOST, SMTP_PORT). Emails will not be sent.');
    return null;
  }
  transporter = nodemailer.createTransport({
    host: env.smtpHost,
    port: env.smtpPort,
    secure: env.smtpPort === 465,
    auth: env.smtpUser && env.smtpPass ? { user: env.smtpUser, pass: env.smtpPass } : undefined,
  });
  return transporter;
}

async function sendViaSMTP(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  const transport = getTransporter();
  if (!transport) return;
  await transport.sendMail({
    from: env.mailFrom,
    to,
    subject,
    html,
    attachments: attachments?.map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content, a.encoding === 'base64' ? 'base64' : 'utf8'),
      contentType: a.contentType,
    })),
  });
}

// ── Azure Graph API transport ─────────────────────────────────────────────────

interface GraphTokenCache {
  accessToken: string;
  expiresAt: number; // ms
}

let graphTokenCache: GraphTokenCache | null = null;

async function getGraphAccessToken(): Promise<string> {
  const now = Date.now();
  if (graphTokenCache && graphTokenCache.expiresAt > now + 60_000) {
    return graphTokenCache.accessToken;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.azureGraphClientId,
    client_secret: env.azureGraphClientSecret,
    scope: 'https://graph.microsoft.com/.default',
  });

  const response = await fetch(env.azureGraphTokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`[email] Graph token fetch failed [${response.status}]: ${errorText}`);
  }

  const data = await response.json() as { access_token: string; expires_in: number };
  graphTokenCache = { accessToken: data.access_token, expiresAt: now + data.expires_in * 1000 };
  return graphTokenCache.accessToken;
}

async function sendViaGraph(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  const accessToken = await getGraphAccessToken();
  const fromEmail = env.azureGraphFromEmail;

  const payload = {
    message: {
      subject,
      body: { contentType: 'HTML', content: html },
      toRecipients: [{ emailAddress: { address: to } }],
      attachments: attachments?.map((a) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: a.filename,
        contentType: a.contentType || 'application/octet-stream',
        contentBytes: a.content,
      })),
    },
    saveToSentItems: false,
  };

  const response = await fetch(
    `https://graph.microsoft.com/v1.0/users/${fromEmail}/sendMail`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  );

  // Graph returns 202 Accepted on success
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`[email] Graph sendMail failed [${response.status}]: ${errorText}`);
  }
}

async function sendViaSendgrid(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  const response = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.sendgridApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: { email: env.sendgridFromEmail || env.mailFrom },
      personalizations: [{ to: [{ email: to }] }],
      subject,
      content: [{ type: 'text/html', value: html }],
      attachments: attachments?.map((a) => ({
        content: a.content,
        filename: a.filename,
        type: a.contentType || 'application/octet-stream',
        disposition: 'attachment',
      })),
    }),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`[email] SendGrid send failed [${response.status}]: ${errorText}`);
  }
}

// ── ByteMail API transport ────────────────────────────────────────────────────

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function sendViaBytemail(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  if (!env.bytemailApiKey) {
    console.warn('[email] ByteMail enabled but BYTEMAIL_API_KEY is missing. Email skipped.');
    return;
  }

  const body: Record<string, unknown> = {
    to,
    subject,
    html,
    text: htmlToPlainText(html),
  };
  if (env.bytemailFromEmail) body.from = env.bytemailFromEmail;
  else if (env.mailFrom) body.from = env.mailFrom;

  if (attachments?.length) {
    body.attachments = attachments.map((a) => ({
      filename: a.filename,
      content: a.encoding === 'base64' ? a.content : Buffer.from(a.content, 'utf8').toString('base64'),
      contentType: a.contentType || 'application/octet-stream',
    }));
  }

  const response = await fetch(env.bytemailApiUrl, {
    method: 'POST',
    headers: {
      'X-API-Key': env.bytemailApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`[email] ByteMail send failed [${response.status}]: ${errorText}`);
  }
}

// ── Unified dispatcher ────────────────────────────────────────────────────────

/** Whether any email transport is turned on; without one, emails are skipped. */
export const emailSendingEnabled = () => env.isSmtpEnabled || env.isAzureGraphEnabled || env.isSendgridEnabled || env.isBytemailEnabled;

async function sendEmail(
  to: string,
  subject: string,
  rawHtml: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  // Markers no brand filled get the product's (AUT-247).
  const html = applyEmailBrand(rawHtml);
  const { isSmtpEnabled, isAzureGraphEnabled, isSendgridEnabled, isBytemailEnabled } = env;

  const enabledCount =
    (isSmtpEnabled ? 1 : 0) +
    (isAzureGraphEnabled ? 1 : 0) +
    (isSendgridEnabled ? 1 : 0) +
    (isBytemailEnabled ? 1 : 0);

  if (enabledCount > 1) {
    console.warn(
      '[email] Multiple transports enabled — priority: SMTP > Azure Graph > SendGrid > ByteMail.'
    );
  }

  if (enabledCount === 0) {
    // Tests turn every transport off on purpose (AUT-50); don't print this for each email they trigger.
    if (env.nodeEnv === 'test') return;
    console.warn(
      '[email] No transport enabled (IS_SMTP_ENABLED, IS_AZURE_GRAPH_ENABLED, IS_SENDGRID_ENABLED, IS_BYTEMAIL_ENABLED). Email skipped.'
    );
    return;
  }

  if (isSmtpEnabled) return sendViaSMTP(to, subject, html, attachments);
  if (isAzureGraphEnabled) return sendViaGraph(to, subject, html, attachments);
  if (isSendgridEnabled) return sendViaSendgrid(to, subject, html, attachments);
  return sendViaBytemail(to, subject, html, attachments);
}

export interface InviteEmailParams {
  name: string;
  email: string;
  appUrl: string;
  /** One-time link to set password (preferred over emailing a temp password). */
  resetLink: string;
}

export function renderInviteEmail(params: InviteEmailParams): string {
  const { name, email, appUrl, resetLink } = params;
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Your ${PRODUCT_NAME} account</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #4f46e5;">Welcome to ${PRODUCT_NAME}</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>Your ${PRODUCT_NAME} account has been created for <strong>${escapeHtml(email)}</strong>.</p>
  <p>Click the link below to choose your password (expires in 24 hours):</p>
  <p><a href="${escapeHtml(resetLink)}" style="color: #4f46e5;">Set your password</a></p>
  <p>After that, you can sign in at <a href="${escapeHtml(appUrl)}/login" style="color: #4f46e5;">${PRODUCT_NAME}</a>.</p>
  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
  <p style="font-size: 12px; color: #64748b;">This is an automated message. Do not reply.</p>
</body>
</html>
  `.trim();
}

export interface ForgotPasswordEmailParams {
  name: string;
  appUrl: string;
  resetLink: string;
}

export function renderForgotPasswordEmail(params: ForgotPasswordEmailParams): string {
  const { name, resetLink } = params;
  const inner = `${tfHeading(`Reset your ${PRODUCT_NAME} password`, 'You requested a password reset.')}
  <p style="margin:0 0 12px; color:#475569; font-size:14px;">Hi ${escapeHtml(name)},</p>
  <p style="margin:0 0 16px; color:#475569; font-size:14px;">Click the button below to choose a new password. This link expires in 1 hour.</p>
  ${tfCta(resetLink, 'Reset password')}
  <p style="margin:16px 0 0; color:#64748b; font-size:13px;">If you did not request this, you can ignore this email. Your password will stay the same.</p>`;
  return tfEmailWrap(inner, 'indigo');
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Shared HTML layout (Atrium + Customer Portal) ─────────────────────────

export type EmailAccent = 'indigo' | 'green' | 'red';

export function tfDetailTable(rows: { label: string; value: string }[]): string {
  const body = rows
    .map(
      (r) => `
    <tr>
      <td style="padding:10px 14px;border:1px solid #e2e8f0;background:#f1f5f9;color:#64748b;font-size:12px;font-weight:600;vertical-align:top;width:34%;">${escapeHtml(r.label)}</td>
      <td style="padding:10px 14px;border:1px solid #e2e8f0;font-size:14px;color:#0f172a;vertical-align:top;line-height:1.5;">${
        r.value ? escapeHtml(r.value) : '—'
      }</td>
    </tr>`
    )
    .join('');
  return `<table role="presentation" style="width:100%;border-collapse:collapse;border-radius:10px;overflow:hidden;margin:18px 0;">${body}</table>`;
}

export function tfCta(url: string, label: string): string {
  return `<p style="margin:20px 0 8px 0;">
  <a href="${escapeHtml(url)}" style="display:inline-block;background:#4f46e5;color:#fff !important;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;font-size:14px;box-shadow:0 2px 6px rgba(79,70,229,0.35);">${escapeHtml(label)}</a>
</p>
<p style="font-size:12px;color:#64748b;margin:0;">or copy: <a href="${escapeHtml(url)}" style="color:#4f46e5;word-break:break-all;">${escapeHtml(url)}</a></p>`;
}

export function tfNextStepsBox(title: string, lines: string[]): string {
  if (lines.length === 0) return '';
  const items = lines
    .map(
      (line) => `<li style="margin:0 0 6px 0; padding-left:2px; line-height:1.5;">${escapeHtml(line)}</li>`
    )
    .join('');
  return `<div style="background:linear-gradient(180deg,#f8fafc 0%,#f1f5f9 100%);border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin:20px 0;">
  <p style="margin:0 0 8px 0; font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:#475569;">${escapeHtml(title)}</p>
  <ul style="margin:0; padding-left:18px; color:#334155; font-size:14px;">${items}</ul>
</div>`;
}

/**
 * AUT-247: emails to customers carry the workspace's company brand. Templates write these markers, and the send fills
 * them: sendCustomerEmail with the workspace's brand, any other send with the product's.
 */
// Comments, so an email sent without a brand still reads right: the product's name, no logo, no footer.
export const BRAND_NAME = `<!--bn-->${PRODUCT_NAME}<!--/bn-->`;
const BRAND_LOGO = '<!--brand-logo-->';
const BRAND_FOOTER = '<!--brand-footer-->';
const NAME_SLOT = /<!--bn-->[\s\S]*?<!--\/bn-->/g;

/** Fill the brand markers and swap the product's accent colour for the brand's. */
export function applyEmailBrand(html: string, brand: Brand = PRODUCT_BRAND): string {
  const color = brand.color || PRODUCT_COLOR;
  const footer = brand.footer
    ? `<p style="margin:8px 0 0; font-size:12px; color:#64748b; white-space:pre-wrap;">${escapeHtml(brand.footer)}</p>`
    : '';
  const support = brand.supportEmail ? `<p style="margin:8px 0 0; font-size:12px; color:#64748b;">Questions? Write to <a href="mailto:${escapeHtml(brand.supportEmail)}" style="color:${color};">${escapeHtml(brand.supportEmail)}</a>.</p>` : '';
  const logo = brand.logoUrl
    ? `<div style="padding:20px 24px 0;"><img src="${escapeHtml(brand.logoUrl)}" alt="${escapeHtml(brand.name)}" style="max-height:40px;max-width:200px;" /></div>`
    : '';
  let out = html.replace(NAME_SLOT, escapeHtml(brand.name)).split(BRAND_LOGO).join(logo).split(BRAND_FOOTER).join(footer + support);
  if (color.toLowerCase() !== PRODUCT_COLOR) {
    out = out.split(PRODUCT_COLOR).join(color).split('#7c3aed').join(color).split('rgba(79,70,229,0.35)').join('rgba(15,23,42,0.18)');
  }
  return out;
}

export function tfEmailWrap(inner: string, accent: EmailAccent = 'indigo'): string {
  const top =
    accent === 'green'
      ? 'linear-gradient(90deg, #16a34a, #22c55e)'
      : accent === 'red'
        ? 'linear-gradient(90deg, #b91c1c, #ef4444)'
        : 'linear-gradient(90deg, #4f46e5, #7c3aed)';
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width" /></head>
<body style="margin:0;padding:0;background:#f1f5f9;">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px 40px;font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;">
    <div style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(15,23,42,0.08);border:1px solid #e2e8f0;">
      <div style="height:5px;background:${top};"></div>
      ${BRAND_LOGO}
      <div style="padding:28px 24px 32px; color:#0f172a; line-height:1.6;">
        ${inner}
        <p style="margin:28px 0 0; padding-top:20px; border-top:1px solid #e2e8f0; font-size:12px; color:#64748b;">This is an automated message from ${BRAND_NAME}. Please do not reply to this email.</p>
        ${BRAND_FOOTER}
      </div>
    </div>
  </div>
</body>
</html>`;
}

function tfHeading(title: string, subtitle?: string): string {
  const sub = subtitle
    ? `<p style="margin:0 0 16px; color:#475569; font-size:14px;">${escapeHtml(subtitle)}</p>`
    : '';
  return `<p style="font-size:16px; font-weight:600; margin:0 0 8px; color:#0f172a;">${escapeHtml(title)}</p>${sub}`;
}

function tfActorLine(prefix: string, actorName?: string): string {
  if (!actorName) return '';
  return `<p style="margin:0 0 12px; color:#64748b; font-size:14px;">${escapeHtml(prefix)} <strong>${escapeHtml(actorName)}</strong></p>`;
}

function tfExcerptBlock(label: string, text: string): string {
  if (!text.trim()) return '';
  return `<div style="border-left:4px solid #4f46e5;padding:10px 14px;margin:16px 0;background:#eef2ff;border-radius:0 8px 8px 0;">
    <p style="margin:0; font-size:12px; font-weight:600; color:#4338ca;">${escapeHtml(label)}</p>
    <p style="margin:6px 0 0; font-size:14px; color:#312e81; white-space:pre-wrap;">${escapeHtml(text.trim())}</p>
  </div>`;
}

function formatChangeValue(v: unknown): string {
  if (v == null || v === '') return '—';
  return String(v);
}

function issueDetailRows(params: {
  issueKey: string;
  title: string;
  type?: string;
  status?: string;
  statusTransition?: string;
  assigneeName?: string;
  projectName?: string;
}): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [
    { label: 'Issue', value: params.issueKey },
    { label: 'Title', value: params.title },
  ];
  if (params.type) rows.push({ label: 'Type', value: params.type });
  if (params.statusTransition) rows.push({ label: 'Status', value: params.statusTransition });
  else if (params.status) rows.push({ label: 'Status', value: params.status });
  if (params.assigneeName) rows.push({ label: 'Assignee', value: params.assigneeName });
  if (params.projectName) rows.push({ label: 'Project', value: params.projectName });
  return rows;
}

export async function sendInviteEmail(params: InviteEmailParams): Promise<void> {
  await sendEmail(params.email, `Your ${PRODUCT_NAME} account`, renderInviteEmail(params));
}

export interface WorkspaceJoinInviteEmailParams {
  inviteeName: string;
  email: string;
  workspaceName: string;
  inviterName: string;
  appUrl: string;
}

export function renderWorkspaceJoinInviteEmail(params: WorkspaceJoinInviteEmailParams): string {
  const { inviteeName, workspaceName, inviterName, appUrl } = params;
  const loginUrl = `${appUrl.replace(/\/$/, '')}/login`;
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Workspace invitation</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #4f46e5;">You’ve been added to a workspace</h2>
  <p>Hi ${escapeHtml(inviteeName)},</p>
  <p>${escapeHtml(inviterName)} added you to the workspace <strong>${escapeHtml(workspaceName)}</strong> in ${PRODUCT_NAME}.</p>
  <p>Sign in with your existing account — no new password was created for you.</p>
  <p><a href="${escapeHtml(loginUrl)}" style="color: #4f46e5;">Open ${PRODUCT_NAME}</a></p>
  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
  <p style="font-size: 12px; color: #64748b;">This is an automated message. Do not reply.</p>
</body>
</html>
  `.trim();
}

/** An invitation to join a workspace by link (AUT-348). */
export async function sendWorkspaceInvitationEmail(to: string, subject: string, html: string): Promise<void> {
  await sendEmail(to, subject, html);
}

export async function sendWorkspaceJoinInviteEmail(params: WorkspaceJoinInviteEmailParams): Promise<void> {
  await sendEmail(
    params.email,
    `${PRODUCT_NAME}: Join workspace ${params.workspaceName}`,
    renderWorkspaceJoinInviteEmail(params)
  );
}

export async function sendForgotPasswordEmail(to: string, params: ForgotPasswordEmailParams): Promise<void> {
  await sendEmail(to, `Reset your ${PRODUCT_NAME} password`, renderForgotPasswordEmail(params));
}

export interface ConnectSignInEmailParams {
  name: string;
  provider: string;
  providerEmail: string;
  link: string;
}

/** AUT-316: someone signed in with Google or Microsoft as this account's email; the link connects it. */
export function renderConnectSignInEmail(params: ConnectSignInEmailParams): string {
  const { name, provider, providerEmail, link } = params;
  const inner = `${tfHeading(`Connect ${escapeHtml(provider)} sign-in to your ${PRODUCT_NAME} account`, 'Only if this was you.')}
  <p style="margin:0 0 12px; color:#475569; font-size:14px;">Hi ${escapeHtml(name || 'there')},</p>
  <p style="margin:0 0 16px; color:#475569; font-size:14px;">Someone just signed in with the ${escapeHtml(provider)} account ${escapeHtml(providerEmail)} and asked to connect it to your account. After that, it can sign in to your account.</p>
  ${tfCta(link, `Connect ${escapeHtml(provider)}`)}
  <p style="margin:16px 0 0; color:#64748b; font-size:13px;">The link works once, for 30 minutes. If this wasn't you, ignore this email: nothing is connected, and you may want to change your password.</p>`;
  return tfEmailWrap(inner, 'indigo');
}

export async function sendConnectSignInEmail(to: string, params: ConnectSignInEmailParams): Promise<void> {
  await sendEmail(to, `Connect ${params.provider} sign-in to your ${PRODUCT_NAME} account`, renderConnectSignInEmail(params));
}

export interface AccountLockedEmailParams {
  name: string;
  minutes: number;
  resetLink: string;
}

/** Sent when sign-in is locked after too many wrong passwords or codes (AUT-172). */
export function renderAccountLockedEmail(params: AccountLockedEmailParams): string {
  const { name, minutes, resetLink } = params;
  const inner = `${tfHeading(`Sign-in to your ${PRODUCT_NAME} account was paused`, 'There were too many failed sign-in attempts.')}
  <p style="margin:0 0 12px; color:#475569; font-size:14px;">Hi ${escapeHtml(name || 'there')},</p>
  <p style="margin:0 0 16px; color:#475569; font-size:14px;">Someone entered the wrong password or code for your account too many times, so sign-in is paused for ${minutes} minute${minutes === 1 ? '' : 's'}.</p>
  <p style="margin:0 0 16px; color:#475569; font-size:14px;">If this wasn't you, reset your password now. Resetting it also ends the pause.</p>
  ${tfCta(resetLink, 'Reset password')}
  <p style="margin:16px 0 0; color:#64748b; font-size:13px;">If it was you, wait and try again, or reset your password if you've forgotten it.</p>`;
  return tfEmailWrap(inner, 'red');
}

export async function sendAccountLockedEmail(to: string, params: AccountLockedEmailParams): Promise<void> {
  await sendEmail(to, `Sign-in to your ${PRODUCT_NAME} account was paused`, renderAccountLockedEmail(params));
}

export interface SecurityAlertEmailParams {
  subject: string;
  name: string;
  what: string;
  device: string;
  ip: string;
  when: Date;
  notMeUrl: string;
}

/** A sign-in from a new device, or a password or two-factor change (AUT-178), with an "It wasn't me" link. */
export function renderSecurityAlertEmail(params: SecurityAlertEmailParams): string {
  const rows = [
    { label: 'When', value: params.when.toUTCString() },
    { label: 'Browser', value: params.device },
    ...(params.ip ? [{ label: 'IP address', value: params.ip }] : []),
  ];
  const inner = `${tfHeading(params.what)}
  <p style="margin:0 0 12px; color:#475569; font-size:14px;">Hi ${escapeHtml(params.name || 'there')},</p>
  <p style="margin:0 0 16px; color:#475569; font-size:14px;">${escapeHtml(params.what)}.</p>
  ${tfDetailTable(rows)}
  <p style="margin:16px 0; color:#475569; font-size:14px;">If this was you, there's nothing to do. If it wasn't, sign everyone out of your account now, then reset your password.</p>
  ${tfCta(params.notMeUrl, "It wasn't me")}
  <p style="margin:16px 0 0; color:#64748b; font-size:13px;">The link works once, for 7 days.</p>`;
  return tfEmailWrap(inner, 'red');
}

export async function sendSecurityAlertEmail(to: string, params: SecurityAlertEmailParams): Promise<void> {
  await sendEmail(to, params.subject, renderSecurityAlertEmail(params));
}

export interface ProjectInviteEmailParams {
  projectName: string;
  inviterName: string;
  appUrl: string;
  roleName?: string;
}

export function renderProjectInviteEmail(params: ProjectInviteEmailParams): string {
  const { projectName, inviterName, appUrl, roleName } = params;
  const inboxUrl = `${appUrl.replace(/\/$/, '')}/inbox`;
  const rows: { label: string; value: string }[] = [
    { label: 'Project', value: projectName },
    { label: 'Invited by', value: inviterName },
  ];
  if (roleName) rows.push({ label: 'Role', value: roleName });
  const inner = `${tfHeading('Project invitation', `You have been invited to collaborate on a project in ${PRODUCT_NAME}.`)}
${tfDetailTable(rows)}
${tfNextStepsBox('What to do next', [
  `Open your ${PRODUCT_NAME} inbox to accept or decline this invitation.`,
  'Once accepted, you will see the project in your workspace.',
])}
${tfCta(inboxUrl, 'Open inbox')}`;
  return tfEmailWrap(inner, 'indigo');
}

export async function sendProjectInviteEmail(to: string, params: ProjectInviteEmailParams): Promise<void> {
  await sendEmail(to, `Project invitation: ${params.projectName}`, renderProjectInviteEmail(params));
}

// ── Customer Portal request emails (shared layout) ─────────────────────────

const crDetailTable = tfDetailTable;
const crCtaBlock = tfCta;
const crNextStepsBox = tfNextStepsBox;
const crBodyWrap = tfEmailWrap;

export interface CustomerRequestSubmittedParams {
  requesterName: string;
  requestTitle: string;
  orgName: string;
  appUrl: string;
  requestId: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  /** What happens next (org admin path vs direct to Atrium) */
  routingMessage: string;
}

export function renderCustomerRequestSubmittedEmail(p: CustomerRequestSubmittedParams): string {
  const detailUrl = `${p.appUrl}/portal/requests/${p.requestId}`;
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.requesterName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 16px; color:#0f172a;">We’ve received your request and pulled it into the queue.</p>
<p style="margin:0 0 4px; color:#475569; font-size:14px;">You’ll get another email when the status changes. Here’s a snapshot of what you sent:</p>
${crDetailTable([
  { label: 'Title', value: p.requestTitle },
  { label: 'Organisation', value: p.orgName },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type', value: p.typeLabel },
  { label: 'Priority', value: p.priorityLabel },
])}
${crNextStepsBox('What happens next', [p.routingMessage, 'You can add comments and track every step in the customer portal.'])}
${crCtaBlock(detailUrl, 'View request in portal')}`;
  return crBodyWrap(inner, 'indigo');
}

export interface CustomerRequestApprovedByOrgParams {
  requesterName: string;
  requestTitle: string;
  orgName: string;
  appUrl: string;
  requestId: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  reviewerName: string;
  adminNote?: string;
}

export function renderCustomerRequestApprovedByOrgAdminEmail(p: CustomerRequestApprovedByOrgParams): string {
  const detailUrl = `${p.appUrl}/portal/requests/${p.requestId}`;
  const noteBlock =
    p.adminNote && p.adminNote.trim()
      ? `<div style="border-left:4px solid #4f46e5;padding:10px 14px;margin:16px 0;background:#eef2ff;border-radius:0 8px 8px 0;">
        <p style="margin:0; font-size:12px; font-weight:600; color:#4338ca;">Note from your organisation</p>
        <p style="margin:6px 0 0; font-size:14px; color:#312e81; white-space:pre-wrap;">${escapeHtml(p.adminNote.trim())}</p>
      </div>`
      : '';
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.requesterName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 12px; color:#16a34a;">Your organisation has approved this request</p>
<p style="margin:0 0 16px; color:#475569; font-size:14px;">It’s been forwarded to the <strong>${BRAND_NAME}</strong> team for technical review. You don’t need to do anything for now — we’ll notify you if we need more information or when work begins.</p>
${crDetailTable([
  { label: 'Title', value: p.requestTitle },
  { label: 'Organisation', value: p.orgName },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type / Priority', value: `${p.typeLabel} · ${p.priorityLabel}` },
  { label: 'Approved by', value: p.reviewerName },
])}
${noteBlock}
${crNextStepsBox('What happens next', [
  `${BRAND_NAME} reviewers will accept or decline the work based on scope and capacity.`,
  'If accepted, a ticket is created in the project and you’ll receive the ticket key by email.',
])}
${crCtaBlock(detailUrl, 'Open request in portal')}`;
  return crBodyWrap(inner, 'green');
}

export interface CustomerRequestRejectedByOrgParams {
  requesterName: string;
  requestTitle: string;
  orgName: string;
  appUrl: string;
  requestId: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  reason: string;
  adminNote?: string;
}

export function renderCustomerRequestRejectedEmail(p: CustomerRequestRejectedByOrgParams): string {
  const listUrl = `${p.appUrl}/portal/requests`;
  const reasonBlock = p.reason.trim()
    ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 16px;margin:16px 0;">
        <p style="margin:0; font-size:12px; font-weight:700; text-transform:uppercase; color:#b91c1c;">Reason provided</p>
        <p style="margin:8px 0 0; font-size:14px; color:#7f1d1d; white-space:pre-wrap;">${escapeHtml(p.reason.trim())}</p>
      </div>`
    : '';
  const noteBlock =
    p.adminNote && p.adminNote.trim()
      ? `<p style="margin:12px 0 0; font-size:13px; color:#64748b;"><strong>Additional note:</strong> ${escapeHtml(
          p.adminNote.trim()
        )}</p>`
      : '';
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.requesterName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 12px; color:#b91c1c;">This request was not approved at your organisation</p>
<p style="margin:0 0 16px; color:#475569; font-size:14px;">Your organisation admin decided not to send this to ${BRAND_NAME}. You can submit a new request with more detail, or ask your admin if you have questions about this decision.</p>
${crDetailTable([
  { label: 'Request', value: p.requestTitle },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type / Priority', value: `${p.typeLabel} · ${p.priorityLabel}` },
  { label: 'Organisation', value: p.orgName },
])}
${reasonBlock}
${noteBlock}
${crCtaBlock(listUrl, 'View all your requests')}`;
  return crBodyWrap(inner, 'red');
}

export interface CustomerTicketCreatedEmailParams {
  recipientName: string;
  requestTitle: string;
  issueKey: string;
  orgName: string;
  appUrl: string;
  requestId: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  workClassificationLabel?: string;
  ticketPending?: boolean;
}

export function renderTicketCreatedEmail(p: CustomerTicketCreatedEmailParams): string {
  const detailUrl = `${p.appUrl}/portal/requests/${p.requestId}`;
  const pendingNote = p.ticketPending
    ? '<p style="margin:0 0 16px; color:#b45309; font-size:14px;">A project issue was created. The Service Desk ticket is still pending and will appear shortly.</p>'
    : `<p style="margin:0 0 16px; color:#475569; font-size:14px;">${BRAND_NAME} approved this issue and created a <strong>Service Desk ticket</strong> plus a project issue. You can track both from the portal.</p>`;
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.recipientName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 12px; color:#16a34a;">Your work is officially on the board</p>
${pendingNote}
${crDetailTable([
  { label: 'Issue', value: p.issueKey },
  { label: 'From', value: p.requestTitle },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type / Priority', value: `${p.typeLabel} · ${p.priorityLabel}` },
  ...(p.workClassificationLabel
    ? [{ label: 'Classification', value: p.workClassificationLabel }]
    : []),
  { label: 'Organisation', value: p.orgName },
])}
${crNextStepsBox('What you can do', [
  'Open this issue in the portal to see the linked project issue and Service Desk ticket.',
  'Comment on the public ticket thread or on the issue; mention @issue to reach engineers.',
])}
${crCtaBlock(detailUrl, 'View issue in portal')}`;
  return crBodyWrap(inner, 'green');
}

export interface StaffTicketCreatedEmailParams {
  recipientName: string;
  requestTitle: string;
  issueKey: string;
  orgName: string;
  appUrl: string;
  projectId: string;
  issueId: string;
  ticketId?: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  workClassificationLabel?: string;
  ticketPending?: boolean;
}

export function renderStaffTicketCreatedEmail(p: StaffTicketCreatedEmailParams): string {
  const issueUrl = `${p.appUrl}/projects/${p.projectId}/issues/${p.issueId}`;
  const ticketUrl = p.ticketId ? `${p.appUrl}/service/tickets?ticket=${p.ticketId}` : `${p.appUrl}/service/tickets`;
  const pendingNote = p.ticketPending
    ? '<p style="margin:0 0 16px; color:#b45309; font-size:14px;">The Service Desk ticket is still pending. The project issue is ready.</p>'
    : '';
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.recipientName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 12px; color:#16a34a;">Customer issue approved — ticket and project issue created</p>
${pendingNote}
${crDetailTable([
  { label: 'Issue', value: p.issueKey },
  { label: 'Title', value: p.requestTitle },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type / Priority', value: `${p.typeLabel} · ${p.priorityLabel}` },
  ...(p.workClassificationLabel
    ? [{ label: 'Classification', value: p.workClassificationLabel }]
    : []),
  { label: 'Organisation', value: p.orgName },
])}
<p style="margin:16px 0 8px;"><a href="${escapeHtml(ticketUrl)}" style="color:#4f46e5;font-weight:600;">Open Service Desk ticket</a></p>
<p style="margin:0 0 16px;"><a href="${escapeHtml(issueUrl)}" style="color:#4f46e5;font-weight:600;">Open project issue</a></p>`;
  return crBodyWrap(inner, 'green');
}

export interface CustomerTfRejectedEmailParams {
  requesterName: string;
  requestTitle: string;
  orgName: string;
  appUrl: string;
  requestId: string;
  projectLabel: string;
  typeLabel: string;
  priorityLabel: string;
  reason: string;
  teamNote?: string;
}

export function renderTfRejectedEmail(p: CustomerTfRejectedEmailParams): string {
  const listUrl = `${p.appUrl}/portal/requests`;
  const teamNoteBlock =
    p.teamNote && p.teamNote.trim()
      ? `<p style="margin:14px 0 0; font-size:14px; color:#334155; white-space:pre-wrap; border-left:3px solid #e2e8f0; padding-left:12px;">${escapeHtml(
          p.teamNote.trim()
        )}</p>`
      : '';
  const reasonBlock = p.reason.trim()
    ? `<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 16px;margin:16px 0;">
        <p style="margin:0; font-size:12px; font-weight:700; text-transform:uppercase; color:#b91c1c;">Decline reason</p>
        <p style="margin:8px 0 0; font-size:14px; color:#7f1d1d; white-space:pre-wrap;">${escapeHtml(p.reason.trim())}</p>
      </div>`
    : '';
  const inner = `<p style="font-size:15px; margin:0 0 8px; color:#334155;">Hi ${escapeHtml(p.requesterName)},</p>
<p style="font-size:16px; font-weight:600; margin:0 0 12px; color:#b91c1c;">The ${BRAND_NAME} team could not take this request forward</p>
<p style="margin:0 0 16px; color:#475569; font-size:14px;">This isn’t a reflection on you — the team may decline when work is out of scope, duplicates existing effort, or can’t be scheduled right now. You can refine the description and try again, or work with your organisation on another approach.</p>
${crDetailTable([
  { label: 'Request', value: p.requestTitle },
  { label: 'Project', value: p.projectLabel },
  { label: 'Type / Priority', value: `${p.typeLabel} · ${p.priorityLabel}` },
  { label: 'Organisation', value: p.orgName },
])}
${reasonBlock}
${teamNoteBlock}
${crCtaBlock(listUrl, 'Back to your requests')}`;
  return crBodyWrap(inner, 'red');
}

// ── Customer Portal Email Templates (invites) ────────────────────────────────

export function renderCustomerOrgAdminInviteEmail(
  name: string,
  email: string,
  orgName: string,
  appUrl: string,
  resetLink: string
): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Welcome to ${escapeHtml(orgName)} Customer Portal</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #4f46e5;">Welcome to ${escapeHtml(orgName)} on ${BRAND_NAME}</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>Your customer portal account has been created as the Organization Admin for <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(email)}).</p>
  <p>Click the link below to choose your password (expires in 24 hours):</p>
  <p><a href="${escapeHtml(resetLink)}" style="color: #4f46e5;">Set your password</a></p>
  <p>Then sign in at <a href="${escapeHtml(appUrl)}/login" style="color: #4f46e5;">Customer Portal</a>.</p>
  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
  <p style="font-size: 12px; color: #64748b;">This is an automated message. Do not reply.</p>
</body>
</html>
  `.trim();
}

export function renderCustomerMemberInviteEmail(
  name: string,
  email: string,
  orgName: string,
  appUrl: string,
  resetLink: string
): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>You've been invited to ${escapeHtml(orgName)}</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #4f46e5;">You've been invited to ${escapeHtml(orgName)}</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>You've been invited to join the <strong>${escapeHtml(orgName)}</strong> customer portal (${escapeHtml(email)}).</p>
  <p>Click the link below to choose your password (expires in 24 hours):</p>
  <p><a href="${escapeHtml(resetLink)}" style="color: #4f46e5;">Set your password</a></p>
  <p>Then sign in at <a href="${escapeHtml(appUrl)}/login" style="color: #4f46e5;">Customer Portal</a>.</p>
  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
  <p style="font-size: 12px; color: #64748b;">This is an automated message. Do not reply.</p>
</body>
</html>
  `.trim();
}

export interface IssueAssignedEmailParams {
  issueKey: string;
  title: string;
  type: string;
  status: string;
  assigneeName?: string;
  projectName?: string;
  issueUrl: string;
  changedByName?: string;
}

export function renderIssueAssignedEmail(params: IssueAssignedEmailParams): string {
  const { issueKey, title, type, status, assigneeName, projectName, issueUrl, changedByName } = params;
  const inner = `${tfHeading('Issue assigned to you')}
${tfActorLine('Assigned by', changedByName)}
${tfDetailTable(
  issueDetailRows({ issueKey, title, type, status, assigneeName, projectName })
)}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface IssueUnassignedEmailParams {
  issueKey: string;
  title: string;
  type: string;
  status: string;
  projectName?: string;
  issueUrl: string;
  changedByName?: string;
}

export function renderIssueUnassignedEmail(params: IssueUnassignedEmailParams): string {
  const { issueKey, title, type, status, projectName, issueUrl, changedByName } = params;
  const inner = `${tfHeading('Issue unassigned from you')}
${tfActorLine('Unassigned by', changedByName)}
${tfDetailTable(issueDetailRows({ issueKey, title, type, status, projectName }))}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface IssueStatusChangedEmailParams {
  issueKey: string;
  title: string;
  type: string;
  fromStatus: string;
  toStatus: string;
  assigneeName?: string;
  issueUrl: string;
  changedByName?: string;
}

export function renderIssueStatusChangedEmail(params: IssueStatusChangedEmailParams): string {
  const { issueKey, title, type, fromStatus, toStatus, assigneeName, issueUrl, changedByName } = params;
  const inner = `${tfHeading('Issue status changed')}
${tfActorLine('Updated by', changedByName)}
${tfDetailTable(
  issueDetailRows({
    issueKey,
    title,
    type,
    statusTransition: `${fromStatus} → ${toStatus}`,
    assigneeName,
  })
)}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface TaskMentionedEmailParams {
  issueKey: string;
  issueTitle: string;
  projectName?: string;
  authorName?: string;
  commentExcerpt: string;
  issueUrl: string;
}

export function renderTaskMentionedEmail(params: TaskMentionedEmailParams): string {
  const { issueKey, issueTitle, projectName, authorName, commentExcerpt, issueUrl } = params;
  const inner = `${tfHeading('You were mentioned in a comment')}
${tfActorLine('Mentioned by', authorName)}
${tfDetailTable(
  issueDetailRows({ issueKey, title: issueTitle, projectName })
)}
${tfExcerptBlock('Comment', commentExcerpt)}
${tfCta(issueUrl, 'View comment')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface WatchCommentEmailParams {
  issueKey: string;
  issueTitle: string;
  projectName?: string;
  authorName?: string;
  commentExcerpt: string;
  issueUrl: string;
}

export function renderWatchCommentEmail(params: WatchCommentEmailParams): string {
  const { issueKey, issueTitle, projectName, authorName, commentExcerpt, issueUrl } = params;
  const inner = `${tfHeading('New comment on watched issue')}
${tfActorLine('Comment by', authorName)}
${tfDetailTable(issueDetailRows({ issueKey, title: issueTitle, projectName }))}
${tfExcerptBlock('Comment', commentExcerpt)}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface WatchStatusEmailParams {
  issueKey: string;
  issueTitle: string;
  projectName?: string;
  fromStatus: string;
  toStatus: string;
  actorName?: string;
  issueUrl: string;
}

export function renderWatchStatusEmail(params: WatchStatusEmailParams): string {
  const { issueKey, issueTitle, projectName, fromStatus, toStatus, actorName, issueUrl } = params;
  const inner = `${tfHeading('Status changed on watched issue')}
${tfActorLine('Updated by', actorName)}
${tfDetailTable(
  issueDetailRows({
    issueKey,
    title: issueTitle,
    projectName,
    statusTransition: `${fromStatus} → ${toStatus}`,
  })
)}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export interface FieldChangeRow {
  field: string;
  from?: unknown;
  to?: unknown;
}

export interface WatchFieldEmailParams {
  issueKey: string;
  issueTitle: string;
  projectName?: string;
  changes: FieldChangeRow[];
  actorName?: string;
  issueUrl: string;
  summary?: string;
}

export interface ReleaseDeployedEmailParams {
  versionName: string;
  environmentName: string;
  projectName: string;
  releasedAt: string;
  issueCount: number;
  actionLabel: 'Release' | 'Promotion';
  versionsUrl: string;
  releasedByName?: string;
}

export function renderReleaseDeployedEmail(params: ReleaseDeployedEmailParams): string {
  const {
    versionName,
    environmentName,
    projectName,
    releasedAt,
    issueCount,
    actionLabel,
    versionsUrl,
    releasedByName,
  } = params;
  const inner = `${tfHeading(`${actionLabel}: ${versionName} → ${environmentName}`)}
${tfActorLine('Released by', releasedByName)}
${tfDetailTable([
  { label: 'Project', value: projectName },
  { label: 'Version', value: versionName },
  { label: 'Environment', value: environmentName },
  { label: 'Released at', value: releasedAt },
  { label: 'Issues in release', value: String(issueCount) },
])}
${tfCta(versionsUrl, 'View release notes')}`;
  return tfEmailWrap(inner, 'indigo');
}

export function renderWatchFieldEmail(params: WatchFieldEmailParams): string {
  const { issueKey, issueTitle, projectName, changes, actorName, issueUrl, summary } = params;
  const changeRows =
    changes.length > 0
      ? changes.slice(0, 8).map((c) => ({
          label: c.field,
          value: `${formatChangeValue(c.from)} → ${formatChangeValue(c.to)}`,
        }))
      : summary
        ? [{ label: 'Update', value: summary }]
        : [{ label: 'Update', value: 'Issue fields were updated' }];
  const inner = `${tfHeading('Watched issue updated')}
${tfActorLine('Updated by', actorName)}
${tfDetailTable(issueDetailRows({ issueKey, title: issueTitle, projectName }))}
${tfDetailTable(changeRows)}
${tfCta(issueUrl, 'Open issue')}`;
  return tfEmailWrap(inner, 'indigo');
}

export function renderTicketClosedEmail(
  requesterName: string,
  requestTitle: string,
  issueKey: string,
  orgName: string,
  appUrl: string
): string {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Ticket Closed</title></head>
<body style="font-family: system-ui, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <h2 style="color: #4f46e5;">Ticket Closed: ${escapeHtml(issueKey)}</h2>
  <p>Hi ${escapeHtml(requesterName)},</p>
  <p>Your ticket <strong>${escapeHtml(issueKey)}</strong> for request <strong>${escapeHtml(requestTitle)}</strong> from <strong>${escapeHtml(orgName)}</strong> has been resolved and closed.</p>
  <p>Thank you for your patience!</p>
  <p><a href="${escapeHtml(appUrl)}/portal/requests" style="color: #4f46e5;">View your requests</a></p>
  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
  <p style="font-size: 12px; color: #64748b;">This is an automated message. Do not reply.</p>
</body>
</html>
  `.trim();
}

/**
 * An email to someone outside the company (a customer, a candidate, a vendor). With `brand`, it carries that
 * workspace's name, logo, colour and footer (AUT-247); pass brandOf(workspace) or brandOfCustomerOrg(customerOrg).
 */
export async function sendCustomerEmail(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[],
  brand?: Brand
): Promise<void> {
  const b = brand ?? PRODUCT_BRAND;
  await sendEmail(to, subject.replace(NAME_SLOT, b.name), applyEmailBrand(html, b), attachments);
}
