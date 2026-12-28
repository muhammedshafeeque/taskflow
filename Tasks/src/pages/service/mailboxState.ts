/** AUT-250: a support mailbox as the settings page sees it (never its passwords). */
export type Mailbox = {
  id: string;
  name: string;
  address: string;
  displayName: string;
  imap: { host: string; port: number; secure: boolean; user: string };
  smtp: { host: string; port: number; secure: boolean; user: string } | null;
  hasPassword: boolean;
  hasSmtpPassword: boolean;
  folder: string;
  intervalMinutes: number;
  defaultQueue: string;
  defaultPriority: 'low' | 'medium' | 'high' | 'urgent';
  acknowledge: boolean;
  active: boolean;
  lastCheckAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  failures: number;
  paused: boolean;
};

const when = (d: string | null) => (d ? new Date(d).toLocaleString() : 'never');

/** One line on how the mailbox is doing. */
export function stateOf(m: Mailbox): string {
  if (!m.active) return 'Off';
  if (m.paused) return `Paused after ${m.failures} failed checks: ${m.lastError ?? 'unknown error'}`;
  if (m.lastError) return `Last check failed: ${m.lastError}`;
  return `Checked ${when(m.lastSuccessAt)}`;
}
