/**
 * Backstop for AUT-50 (Jest `setupFilesAfterEnv`): even if a test switches a transport back on, nothing
 * reaches a real mail provider. Calls to known provider hosts (and to the ByteMail URL from `.env`) are
 * refused, real nodemailer transports cannot send, and any test that tried fails with a clear message.
 * Tests that mock `fetch` or `nodemailer` themselves are unaffected.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

const attempts: string[] = [];

const hosts = [/(^|\.)sendgrid\.com$/i, /(^|\.)graph\.microsoft\.com$/i, /(^|\.)login\.microsoftonline\.com$/i, /bytemail/i];
try {
  const configured = dotenv.parse(fs.readFileSync(path.join(__dirname, '../../.env'))).BYTEMAIL_API_URL;
  if (configured) hosts.push(new RegExp(`^${new URL(configured).hostname.replace(/\./g, '\\.')}$`, 'i'));
} catch {
  /* no .env, or no ByteMail URL in it */
}

const block = (what: string): Error => {
  attempts.push(what);
  return new Error(`[test] Blocked a real email send: ${what}. Mock the email service or notification dispatch in this test.`);
};

const realFetch = globalThis.fetch;
if (realFetch) {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      /* relative or invalid URL: not a mail provider */
    }
    if (host && hosts.some((h) => h.test(host))) throw block(`fetch ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
}

// Replaced directly (not jest.spyOn) so a test's jest.restoreAllMocks() cannot undo it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodemailer = require('nodemailer') as { createTransport: (...a: unknown[]) => unknown };
nodemailer.createTransport = () => ({
  sendMail: async (msg: { to?: unknown }) => {
    throw block(`SMTP send to ${String(msg?.to ?? 'someone')}`);
  },
  verify: async () => {
    throw block('SMTP connection check');
  },
  close: () => undefined,
});

/** Blocked attempts so far, cleared as they are read (for the guard's own tests). */
export function drainBlockedEmail(): string[] {
  return attempts.splice(0);
}

afterEach(() => {
  if (!attempts.length) return;
  const tried = attempts.splice(0);
  throw new Error(`This test tried to send real email (${tried.join('; ')}). Mock the email service or notification dispatch.`);
});
