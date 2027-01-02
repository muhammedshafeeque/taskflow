import tls from 'tls';
import { isIP } from 'net';
import { MonitorAlertRule, MonitorUptimeCheck } from './monitor.models';
import { evaluateMonitorAlerts } from './alert.service';

/**
 * SSL certificate and domain expiry for uptime checks (AUT-422). Each HTTPS check's certificate is read every few
 * hours and its domain's registration is looked up over RDAP once a day. The `cert_expiry` trigger fires once for
 * each threshold crossed (30, 14, 7 and 1 days by default, and when it has expired), and once a day while the
 * certificate is invalid.
 */

const DAY = 86_400_000;
export const SSL_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
export const DOMAIN_CHECK_EVERY_MS = DAY;
export const DEFAULT_EXPIRY_DAYS = [30, 14, 7, 1];

export type CertInfo = {
  validFrom?: Date;
  validTo?: Date;
  issuer?: string;
  subject?: string;
  authorized: boolean;
  error?: string;
  checkedAt: Date;
};

export type DomainInfo = { name: string; expiresAt?: Date; registrar?: string; error?: string; checkedAt: Date };

/** Whole days left until a date, rounded down; negative once it has passed. */
export function daysLeft(until: Date | string | undefined, now = new Date()): number | null {
  if (!until) return null;
  const t = new Date(until).getTime();
  if (Number.isNaN(t)) return null;
  return Math.floor((t - now.getTime()) / DAY);
}

/**
 * The thresholds newly crossed for one expiry date. 0 stands for "has expired". Thresholds already reported for the
 * same date are skipped, so a renewed certificate (a new date) starts over.
 */
export function crossedThresholds(days: number, thresholds: number[], alreadySent: string[], kind: string, expiresAt: Date): number[] {
  const stamp = expiresAt.toISOString().slice(0, 10);
  const all = [...new Set([...thresholds.filter((t) => Number.isFinite(t) && t > 0), 0])].sort((a, b) => b - a);
  return all.filter((t) => (t === 0 ? days < 0 : days <= t) && !alreadySent.includes(`${kind}:${stamp}:${t}`));
}

export function sentKey(kind: string, expiresAt: Date, t: number) {
  return `${kind}:${expiresAt.toISOString().slice(0, 10)}:${t}`;
}

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'ac', 'edu', 'ltd', 'plc', 'nic', 'res', 'gen', 'firm', 'ind', 'me', 'or', 'ne']);

/** The domain someone registers for a host name: api.example.co.in → example.co.in. Null for IPs and single labels. */
export function registrableDomain(host: string): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || isIP(h)) return null;
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  if (labels.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(sld)) return labels.slice(-3).join('.');
  return labels.slice(-2).join('.');
}

type RdapEntity = { roles?: string[]; vcardArray?: [string, Array<[string, unknown, string, unknown]>] };

/** Reads the expiry date and registrar from an RDAP domain answer. */
export function parseRdap(body: unknown): { expiresAt?: Date; registrar?: string } {
  const b = (body ?? {}) as { events?: Array<{ eventAction?: string; eventDate?: string }>; entities?: RdapEntity[] };
  const exp = (b.events ?? []).find((e) => /expiration/i.test(String(e.eventAction ?? '')));
  const expiresAt = exp?.eventDate ? new Date(exp.eventDate) : undefined;
  const reg = (b.entities ?? []).find((e) => (e.roles ?? []).includes('registrar'));
  const fn = reg?.vcardArray?.[1]?.find((f) => f[0] === 'fn');
  return {
    expiresAt: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : undefined,
    registrar: typeof fn?.[3] === 'string' ? fn[3] : undefined,
  };
}

function nameOf(entity: tls.PeerCertificate['issuer'] | undefined): string | undefined {
  if (!entity) return undefined;
  const e = entity as unknown as Record<string, string | string[]>;
  const pick = (k: string) => (Array.isArray(e[k]) ? (e[k] as string[])[0] : (e[k] as string | undefined));
  return pick('O') || pick('CN') || undefined;
}

/** Opens a TLS connection and reads the certificate, without refusing an invalid one, so its problem can be shown. */
export function readCertificate(host: string, port = 443, timeoutMs = 10_000): Promise<CertInfo> {
  return new Promise((resolve) => {
    const checkedAt = new Date();
    let done = false;
    const finish = (info: CertInfo) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(info);
    };
    const socket = tls.connect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.valid_to) {
        finish({ authorized: false, error: 'No certificate', checkedAt });
        return;
      }
      finish({
        validFrom: new Date(cert.valid_from),
        validTo: new Date(cert.valid_to),
        issuer: nameOf(cert.issuer),
        subject: nameOf(cert.subject),
        authorized: socket.authorized,
        error: socket.authorized ? undefined : String(socket.authorizationError ?? 'Certificate is not trusted'),
        checkedAt,
      });
    });
    socket.on('timeout', () => finish({ authorized: false, error: 'TLS connection timed out', checkedAt }));
    socket.on('error', (err) => finish({ authorized: false, error: err.message.slice(0, 300), checkedAt }));
  });
}

export async function lookupDomain(domain: string): Promise<DomainInfo> {
  const checkedAt = new Date();
  try {
    const res = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      headers: { Accept: 'application/rdap+json, application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { name: domain, error: `RDAP lookup failed (${res.status})`, checkedAt };
    return { name: domain, ...parseRdap(await res.json()), checkedAt };
  } catch (err) {
    return { name: domain, error: (err instanceof Error ? err.message : 'RDAP lookup failed').slice(0, 300), checkedAt };
  }
}

/** The thresholds the project's cert_expiry rules ask for, or the defaults. */
async function projectThresholds(projectId: unknown): Promise<number[]> {
  const rules = await MonitorAlertRule.find({ projectId, enabled: true, trigger: 'cert_expiry' }).select('conditions').lean();
  const all = rules.flatMap((r) => {
    const d = (r.conditions as { expiryDays?: unknown } | undefined)?.expiryDays;
    return Array.isArray(d) ? d.map(Number) : DEFAULT_EXPIRY_DAYS;
  });
  return all.length ? [...new Set(all)] : DEFAULT_EXPIRY_DAYS;
}

type CheckDoc = {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  environmentId?: unknown;
  appId?: unknown;
  name?: string;
  url: string;
  ssl?: CertInfo;
  domain?: DomainInfo;
  expiryAlertsSent?: string[];
};

/** Refreshes certificate and domain details when they are due, and raises cert_expiry alerts. */
export async function refreshExpiry(check: CheckDoc, now = new Date()): Promise<void> {
  let url: URL;
  try {
    url = new URL(check.url);
  } catch {
    return;
  }
  const $set: Record<string, unknown> = {};
  const sslDue = url.protocol === 'https:' && (!check.ssl?.checkedAt || now.getTime() - new Date(check.ssl.checkedAt).getTime() >= SSL_CHECK_EVERY_MS);
  const domainName = registrableDomain(url.hostname);
  const domainDue =
    Boolean(domainName) &&
    (!check.domain?.checkedAt || check.domain.name !== domainName || now.getTime() - new Date(check.domain.checkedAt).getTime() >= DOMAIN_CHECK_EVERY_MS);
  if (!sslDue && !domainDue) return;

  const ssl = sslDue ? await readCertificate(url.hostname, url.port ? Number(url.port) : 443) : check.ssl;
  const domain = domainDue && domainName ? await lookupDomain(domainName) : check.domain;
  if (sslDue) $set.ssl = ssl;
  if (domainDue) $set.domain = domain;

  const thresholds = await projectThresholds(check.projectId);
  const sent = [...(check.expiryAlertsSent ?? [])];
  const events: Array<{ expiryKind: string; daysLeft: number; thresholds: number[]; expiresAt?: Date; invalid?: boolean; message: string }> = [];
  const host = url.hostname;
  for (const [kind, until] of [
    ['ssl', sslDue ? ssl?.validTo : undefined],
    ['domain', domainDue ? domain?.expiresAt : undefined],
  ] as const) {
    if (!until) continue;
    const days = daysLeft(until, now);
    if (days === null) continue;
    const crossed = crossedThresholds(days, thresholds, sent, kind, new Date(until));
    if (!crossed.length) continue;
    crossed.forEach((t) => sent.push(sentKey(kind, new Date(until), t)));
    const what = kind === 'ssl' ? `SSL certificate for ${host}` : `Domain ${domain?.name ?? host}`;
    events.push({
      expiryKind: kind,
      daysLeft: days,
      thresholds: crossed,
      expiresAt: new Date(until),
      message: days < 0 ? `${what} expired on ${new Date(until).toUTCString()}` : `${what} expires in ${days} day${days === 1 ? '' : 's'} (${new Date(until).toUTCString()})`,
    });
  }
  if (sslDue && ssl && !ssl.authorized) {
    const key = `invalid:${now.toISOString().slice(0, 10)}`;
    if (!sent.includes(key)) {
      sent.push(key);
      events.push({ expiryKind: 'ssl', daysLeft: daysLeft(ssl.validTo, now) ?? 0, thresholds: [], invalid: true, message: `SSL certificate for ${host} is not valid: ${ssl.error ?? 'unknown problem'}` });
    }
  }
  // Keep the list short: only this year's entries matter.
  $set.expiryAlertsSent = sent.slice(-60);
  await MonitorUptimeCheck.updateOne({ _id: check._id }, { $set });

  for (const e of events) {
    evaluateMonitorAlerts({
      kind: 'expiry',
      orgId: String(check.taskflowOrganizationId),
      projectId: String(check.projectId),
      environmentId: check.environmentId ? String(check.environmentId) : undefined,
      appId: check.appId ? String(check.appId) : undefined,
      fields: {
        checkId: String(check._id),
        url: check.url,
        expiryKind: e.expiryKind,
        daysLeft: String(e.daysLeft),
        thresholds: e.thresholds.join(','),
        invalid: e.invalid ? 'true' : 'false',
        expiresAt: e.expiresAt ? e.expiresAt.toISOString() : '',
        message: e.message,
      },
    });
  }
}
