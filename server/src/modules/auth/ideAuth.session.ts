import crypto from 'crypto';
import { AuthOneTime, hashKey } from './authOneTime.model';

/**
 * IDE sign-in (VS Code / Cursor extension): the IDE starts a session, the user approves it in the browser, and the IDE
 * exchanges the one-time code. Sessions live in MongoDB (AUT-315), so each step may reach a different API server and
 * survive a restart; the code is taken once, atomically.
 */
export interface IdeAuthSession {
  sid: string;
  redirectUri: string;
  state: string;
  userId?: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 5 * 60 * 1000;
const CODE_TTL_MS = 2 * 60 * 1000;

/** For tests: forget every IDE session. */
export async function clearIdeAuthSessionsForTests(): Promise<void> {
  await AuthOneTime.deleteMany({ kind: 'ide_session' });
}

export function isAllowedIdeRedirectUri(redirectUri: string): boolean {
  try {
    const u = new URL(redirectUri);
    if (u.protocol !== 'vscode:' && u.protocol !== 'cursor:') return false;
    // vscode://atrium.atrium-workbench/... or vscode://atrium.atrium-workbench?...
    const hostPath = `${u.hostname}${u.pathname}`.replace(/\/+$/, '');
    return (
      hostPath === 'atrium.atrium-workbench' ||
      hostPath.startsWith('atrium.atrium-workbench/')
    );
  } catch {
    return false;
  }
}

export async function createIdeSession(input: { redirectUri: string; state: string }): Promise<IdeAuthSession> {
  if (!isAllowedIdeRedirectUri(input.redirectUri)) {
    throw new Error('INVALID_REDIRECT_URI');
  }
  if (!input.state || input.state.length < 8) {
    throw new Error('INVALID_STATE');
  }
  const sid = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await AuthOneTime.create({ kind: 'ide_session', key: hashKey(sid), data: { redirectUri: input.redirectUri, state: input.state }, expiresAt: new Date(expiresAt) });
  return { sid, redirectUri: input.redirectUri, state: input.state, expiresAt };
}

export async function getIdeSession(sid: string): Promise<IdeAuthSession | undefined> {
  if (!sid) return undefined;
  const doc = await AuthOneTime.findOne({ kind: 'ide_session', key: hashKey(sid), expiresAt: { $gt: new Date() } }).lean();
  if (!doc) return undefined;
  const d = doc.data as { redirectUri: string; state: string; userId?: string };
  return { sid, redirectUri: d.redirectUri, state: d.state, userId: d.userId, expiresAt: new Date(doc.expiresAt).getTime() };
}

/** The user approves the IDE's session: a new one-time code replaces any unused one, valid for 2 minutes. */
export async function approveIdeSession(sid: string, userId: string): Promise<{ code: string; redirectUri: string; state: string }> {
  const code = crypto.randomBytes(24).toString('hex');
  const doc = await AuthOneTime.findOneAndUpdate(
    { kind: 'ide_session', key: hashKey(sid || ''), expiresAt: { $gt: new Date() } },
    { $set: { codeKey: hashKey(code), 'data.userId': userId, expiresAt: new Date(Date.now() + CODE_TTL_MS) } },
    { new: true }
  ).lean();
  if (!doc) throw new Error('SESSION_NOT_FOUND');
  const d = doc.data as { redirectUri: string; state: string };
  return { code, redirectUri: d.redirectUri, state: d.state };
}

/** The IDE swaps the code for the user, once; the state must match the one it started with. */
export async function exchangeIdeCode(code: string, state: string): Promise<{ userId: string }> {
  const codeKey = hashKey(code || '');
  const taken = await AuthOneTime.findOneAndDelete({ kind: 'ide_session', codeKey, 'data.state': state, expiresAt: { $gt: new Date() } }).lean();
  if (taken) {
    const userId = (taken.data as { userId?: string }).userId;
    if (!userId) throw new Error('INVALID_CODE');
    return { userId };
  }
  // Why not: a wrong state keeps the code for the right one; an expired session goes.
  const found = await AuthOneTime.findOne({ kind: 'ide_session', codeKey }).lean();
  if (!found) throw new Error('INVALID_CODE');
  if (new Date(found.expiresAt).getTime() <= Date.now()) {
    await AuthOneTime.deleteOne({ _id: found._id });
    throw new Error('EXPIRED');
  }
  throw new Error('STATE_MISMATCH');
}
