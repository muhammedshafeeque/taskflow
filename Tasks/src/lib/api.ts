import type { SubtaskChoice, TrashEntry } from './issueTrash';
import { tooLargeMessage, uploadRoute } from './uploadLimits';
import type { CreationOptions, RequestOptions } from './passkey';
import { withClosedPayrollYes } from './closedPayroll';
import { monitorHttp, skipClientHttp } from './monitorClient';
import { startUpload, type UploadHandle } from './uploadTracker';
import { SESSION_IDLE_STORAGE_KEY } from './sessionIdle';
import type { WorkspaceDefaults } from './workspaceDefaults';
import { API_BASE, WS_URL } from '../config';


/** Absolute URL of an API path (API_BASE may be relative when served behind the same host). */
export function absoluteApiUrl(path = ''): string {
  return new URL(`${API_BASE.replace(/\/$/, '')}${path}`, window.location.origin).href;
}
// The socket's address comes from config.ts (AUT-248).
export { WS_URL };

export const ACCESS_STORAGE_KEY = 'pm_access_token';
const REFRESH_STORAGE_KEY = 'pm_refresh_token';

/** Persisted active Atrium workspace; sent as `X-Organization-Id` on API requests. */
export const TASKFLOW_ACTIVE_ORG_STORAGE_KEY = 'taskflow_active_organization_id';

function taskflowOrgHeaders(): Record<string, string> {
  try {
    const id = localStorage.getItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY);
    if (id?.trim()) return { 'X-Organization-Id': id.trim() };
  } catch {
    /* ignore */
  }
  return {};
}

/** Login/refresh endpoints must not recurse into silent refresh on 401. */
function isAuthBootstrapPath(path: string): boolean {
  return /^\/auth\/(login|register|refresh|oauth\/exchange|2fa\/verify|2fa\/passkey\/|passkey\/login|not-me|sso\/|forgot-password|reset-password|public-config)/.test(
    path
  );
}

let refreshInFlight: Promise<string | null> | null = null;


/** Remember the server's idle timeout from a token response. */
export function rememberSessionIdle(tokens: { sessionIdleMinutes?: number } | undefined): void {
  const m = tokens?.sessionIdleMinutes;
  if (typeof m === 'number' && m > 0) {
    try {
      localStorage.setItem(SESSION_IDLE_STORAGE_KEY, String(m));
    } catch {
      /* storage blocked: the default applies */
    }
  }
}

/** Runs `fn` while holding a lock shared by every tab, so only one tab refreshes at a time. */
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
  if (!locks?.request) return fn();
  return locks.request('pm-auth-refresh', fn) as Promise<T>;
}

/** The session is over (the server refused the refresh token): sign out in every tab. */
function sessionEnded(): null {
  window.dispatchEvent(new CustomEvent('auth:unauthorized'));
  return null;
}

/**
 * Exchange the refresh token for a new access (+ rotated refresh) token. Returns the new access token, or null.
 * Signs out only when the server says the session has ended; a busy server, a rate limit or no connection
 * leaves the user signed in so the next request can try again (AUT-76).
 */
async function tryRefreshAccessToken(): Promise<string | null> {
  if (refreshInFlight) return refreshInFlight;
  const startedWith = localStorage.getItem(REFRESH_STORAGE_KEY);
  refreshInFlight = withRefreshLock(async () => {
    const refreshToken = localStorage.getItem(REFRESH_STORAGE_KEY);
    if (!refreshToken) return sessionEnded();
    // Another tab refreshed while this one waited: use its tokens.
    if (startedWith && refreshToken !== startedWith) {
      const accessToken = localStorage.getItem(ACCESS_STORAGE_KEY);
      if (accessToken) {
        window.dispatchEvent(new CustomEvent('auth:tokens-refreshed', { detail: { accessToken } }));
        return accessToken;
      }
    }
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...taskflowOrgHeaders(),
        },
        body: JSON.stringify({ refreshToken }),
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        data?: { tokens?: { accessToken?: string; refreshToken?: string; sessionIdleMinutes?: number } };
      };
      const accessToken = json?.data?.tokens?.accessToken;
      const nextRefresh = json?.data?.tokens?.refreshToken;
      if (res.status === 401 || res.status === 400 || res.status === 403) return sessionEnded();
      if (!res.ok || !json?.success || !accessToken) return null;
      localStorage.setItem(ACCESS_STORAGE_KEY, accessToken);
      if (nextRefresh) localStorage.setItem(REFRESH_STORAGE_KEY, nextRefresh);
      rememberSessionIdle(json.data?.tokens);
      window.dispatchEvent(
        new CustomEvent('auth:tokens-refreshed', { detail: { accessToken } })
      );
      return accessToken;
    } catch {
      return null;
    }
  }).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  message?: string;
  status?: number;
}

/** Shown when the server can't be reached at all. */
export const NETWORK_ERROR_MESSAGE = 'Can’t reach the server. Check your connection and try again.';

async function request<T>(
  path: string,
  options: RequestInit & { token?: string; _retried?: boolean } = {}
): Promise<ApiResponse<T>> {
  const { token, _retried, ...init } = options;
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...taskflowOrgHeaders(),
    ...(init.headers as Record<string, string>),
  };
  if (token) {
    (headers as Record<string, string>)['Authorization'] = `Bearer ${token}`;
  }

  const url = `${API_BASE}${path}`;
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store', ...init, headers });
  } catch (err) {
    // A cancelled request still rejects, for callers that abort on purpose.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    // Server unreachable or connection dropped: report it like any failed request instead of throwing, so
    // screens show the error and stop "saving" (AUT-70).
    return { success: false, status: 0, message: NETWORK_ERROR_MESSAGE };
  }
  const durationMs = Math.round(
    (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started
  );
  if (res.status !== 304 && !skipClientHttp(url)) {
    monitorHttp({
      method: String(init.method || 'GET'),
      url,
      status: res.status,
      durationMs,
    });
  }
  const json = await res.json().catch(() => ({}));

  if (!res.ok) {
    if (res.status === 401 && !_retried && token && !isAuthBootstrapPath(path)) {
      const nextAccess = await tryRefreshAccessToken();
      if (nextAccess) {
        return request<T>(path, { ...options, token: nextAccess, _retried: true });
      }
      // tryRefreshAccessToken signs out itself when the session has ended.
    } else if (res.status === 401 && !isAuthBootstrapPath(path)) {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    }
    const errJson = json as ApiResponse<T>;
    return {
      success: false,
      status: res.status,
      message: errJson.message || res.statusText || 'Request failed',
      data: errJson.data,
    };
  }
  return json as ApiResponse<T>;
}

export const api = {
  get: <T>(path: string, token?: string) =>
    request<T>(path, { method: 'GET', token }),

  post: <T>(path: string, body: unknown, token?: string) =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body), token }),

  patch: <T>(path: string, body: unknown, token?: string) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body), token }),

  put: <T>(path: string, body: unknown, token?: string) =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body), token }),

  delete: <T>(path: string, token?: string) =>
    request<T>(path, { method: 'DELETE', token }),

  deleteWithBody: <T>(path: string, body: unknown, token?: string) =>
    request<T>(path, { method: 'DELETE', body: JSON.stringify(body), token }),
};

export type UploadedFile = { url: string; originalName: string; mimeType: string; size: number };
export type UploadResponse = ApiResponse<UploadedFile> & { cancelled?: boolean };

/** XHR because fetch cannot report upload progress. `status` is 0 when no response arrived. */
function postUpload(file: File, token: string | undefined, upload: UploadHandle): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve) => {
    const noResponse = () => resolve({ status: 0, json: {} });
    if (upload.signal.aborted) {
      noResponse();
      return;
    }
    const formData = new FormData();
    formData.append('file', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}/uploads`);
    for (const [name, value] of Object.entries(taskflowOrgHeaders())) xhr.setRequestHeader(name, value);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) upload.progress(e.loaded / e.total);
    };
    xhr.upload.onload = () => upload.processing();
    xhr.onload = () => {
      let json: unknown = {};
      try {
        json = JSON.parse(xhr.responseText);
      } catch {
        /* non-JSON error page, e.g. from the proxy */
      }
      resolve({ status: xhr.status, json });
    };
    xhr.onerror = noResponse;
    xhr.onabort = noResponse;
    upload.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(formData);
  });
}

async function sendUpload(file: File, token: string | undefined, upload: UploadHandle, retried = false): Promise<UploadResponse> {
  const { status, json } = await postUpload(file, token, upload);
  if (upload.signal.aborted) return { success: false, cancelled: true, message: 'Upload cancelled' };
  if (status >= 200 && status < 300) return json as UploadResponse;
  if (status === 401) {
    const nextAccess = token && !retried ? await tryRefreshAccessToken() : null;
    if (nextAccess) return sendUpload(file, nextAccess, upload, true);
    if (retried) window.dispatchEvent(new CustomEvent('auth:unauthorized'));
  }
  const fallback =
    status === 0 ? 'Upload failed. Check your connection and try again.' : status === 413 ? 'File is too large' : 'Upload failed';
  return { success: false, message: (json as ApiResponse).message || fallback };
}


const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

function uploadMime(file: File): string {
  if (file.type && file.type !== 'application/octet-stream') return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_MIME[ext] || file.type || 'application/octet-stream';
}

function putChunk(
  id: string,
  blob: Blob,
  start: number,
  end: number,
  total: number,
  token: string | undefined,
  upload: UploadHandle
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve) => {
    if (upload.signal.aborted) {
      resolve({ status: 0, json: {} });
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${API_BASE}/uploads/large/${id}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    for (const [name, value] of Object.entries(taskflowOrgHeaders())) xhr.setRequestHeader(name, value);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) upload.progress((start + e.loaded) / total);
    };
    xhr.onload = () => {
      let json: unknown = {};
      try {
        json = JSON.parse(xhr.responseText);
      } catch {
        /* proxy error page */
      }
      resolve({ status: xhr.status, json });
    };
    xhr.onerror = () => resolve({ status: 0, json: {} });
    xhr.onabort = () => resolve({ status: 0, json: {} });
    upload.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

async function sendChunkedUpload(file: File, token: string | undefined, upload: UploadHandle): Promise<UploadResponse> {
  let access = token;
  const started = await api.post<{ id: string; chunkSize: number }>(
    '/uploads/large',
    { originalName: file.name, mimeType: uploadMime(file), size: file.size },
    access
  );
  if (!started.success || !started.data) {
    return { success: false, message: started.message || 'Could not start the upload' };
  }
  const { id, chunkSize } = started.data;
  const fail = async (message: string): Promise<UploadResponse> => {
    if (access) await api.delete(`/uploads/large/${id}`, access);
    return { success: false, message };
  };

  for (let offset = 0; offset < file.size; ) {
    if (upload.signal.aborted) {
      if (access) await api.delete(`/uploads/large/${id}`, access);
      return { success: false, cancelled: true, message: 'Upload cancelled' };
    }
    const end = Math.min(offset + chunkSize, file.size) - 1;
    let attempt = 0;
    let done = false;
    while (!done) {
      const res = await putChunk(id, file.slice(offset, end + 1), offset, end, file.size, access, upload);
      if (upload.signal.aborted) {
        if (access) await api.delete(`/uploads/large/${id}`, access);
        return { success: false, cancelled: true, message: 'Upload cancelled' };
      }
      if (res.status === 401 && access && attempt === 0) {
        const next = await tryRefreshAccessToken();
        if (next) {
          access = next;
          attempt += 1;
          continue;
        }
      }
      if (res.status >= 200 && res.status < 300) {
        done = true;
        break;
      }
      if ((res.status === 0 || res.status >= 500) && attempt < 2) {
        attempt += 1;
        continue;
      }
      const message = (res.json as ApiResponse).message || (res.status === 413 ? 'File is too large' : 'Upload failed');
      return fail(message);
    }
    offset = end + 1;
  }

  upload.processing();
  const finished = await api.post<UploadedFile>(`/uploads/large/${id}/complete`, {}, access);
  if (!finished.success || !finished.data) return fail(finished.message || 'Upload failed');
  return { success: true, data: finished.data };
}

/**
 * Upload progress is published to the upload tracker, so every caller gets a bar in the
 * global tray. Pass `scope` to show it inside a component instead (see useUploads).
 */
export async function uploadFile(file: File, token?: string, options: { scope?: string } = {}): Promise<UploadResponse> {
  const upload = startUpload(file, options.scope);
  // Above the server's direct limit the file goes in chunks, so a large body never sits in API memory; above its
  // overall limit it is refused here, before anything is sent (AUT-254).
  const route = uploadRoute(file.size);
  if (route === 'too_large') {
    const message = tooLargeMessage();
    upload.fail(message);
    return { success: false, message };
  }
  const res = route === 'chunked' ? await sendChunkedUpload(file, token, upload) : await sendUpload(file, token, upload);
  if (res.success || res.cancelled) upload.done();
  else upload.fail(res.message ?? 'Upload failed');
  return res;
}

/* Auth */
export interface TaskflowOrganizationSummary {
  id: string;
  name: string;
  slug: string;
  role: string;
  status?: string;
  logoUrl?: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  userType: 'taskflow' | 'customer';
  // Atrium fields
  role?: string;
  roleId?: string;
  roleName?: string;
  permissions?: string[];
  mustChangePassword?: boolean;
  twoFactorEnabled?: boolean;
  /** Workspace requires 2FA and it isn't set up yet. */
  mustSetupTwoFactor?: boolean;
  /** This install lets them create workspaces (AUT-344). */
  canCreateWorkspace?: boolean;
  createdAt?: string;
  /** Active Atrium workspace (JWT + UI). */
  activeOrganizationId?: string;
  organizations?: TaskflowOrganizationSummary[];
  // Customer fields
  orgId?: string;
  isOrgAdmin?: boolean;
  customerPermissions?: string[];
}

export interface AuthData {
  user: AuthUser;
  tokens: { accessToken: string; refreshToken: string; expiresIn: string; sessionIdleMinutes?: number };
}

export type ClosedPeriodAdjustment = {
  _id: string;
  employeeId: { _id: string; name: string; employeeCode?: string } | string;
  period: string;
  lopDays: number;
  kind: 'recovery' | 'arrears';
  amount: number;
  currency: string;
  reason: string;
  source: 'leave' | 'attendance';
  status: 'pending' | 'applied';
  createdAt: string;
};

export type PasskeyInfo = { id: string; name: string; createdAt?: string; lastUsedAt?: string | null; transports: string[] };
export type TwoFactorStatus = { enabled: boolean; recoveryCodesLeft: number; recoveryCodesLow: boolean; passkeys: PasskeyInfo[]; requiredBy?: 'workspace' | 'organisation' | null };

/** The workspace's password rules, as the sign-in pages see them (AUT-175). */
export type PasswordRulesPublic = { minLength: number; require: Array<'upper' | 'lower' | 'digit' | 'symbol'>; checkBreached: boolean; history: number };

export interface PublicAuthConfig {
  signupEnabled: boolean;
  emailPasswordEnabled: boolean;
  providers: { google: boolean; microsoft: boolean };
  passwordRules?: PasswordRulesPublic;
  uploadLimits?: { directMaxBytes: number; maxBytes: number };
}

export const authApi = {
  publicConfig: () => api.get<PublicAuthConfig>('/auth/public-config'),
  register: (name: string, email: string, password: string) =>
    api.post<AuthData>('/auth/register', { name, email, password }),
  login: (email: string, password: string) =>
    api.post<AuthData | { twoFactorRequired: true; challengeToken: string }>('/auth/login', { email, password }),
  verifyTwoFactor: (challengeToken: string, code: string) => api.post<AuthData>('/auth/2fa/verify', { challengeToken, code }),
  twoFactorSetup: (token: string) =>
    api.post<{ secret: string; otpauthUrl: string; qrDataUrl: string }>('/auth/2fa/setup', {}, token),
  twoFactorConfirm: (code: string, token: string) =>
    api.post<{ enabled: boolean; recoveryCodes: string[]; signedOutSessions?: number }>('/auth/2fa/confirm', { code }, token),
  twoFactorDisable: (code: string, token: string) =>
    api.post<{ enabled: boolean; signedOutSessions?: number }>('/auth/2fa/disable', { code }, token),

  // Recovery codes and passkeys (AUT-176).
  twoFactorStatus: (token: string) => api.get<TwoFactorStatus>('/auth/2fa/status', token),
  regenerateRecoveryCodes: (proof: { code?: string; password?: string }, token: string) =>
    api.post<{ recoveryCodes: string[] }>('/auth/2fa/recovery-codes', proof, token),
  passkeyOptions: (token: string) => api.post<{ token: string; options: CreationOptions }>('/auth/passkeys/options', {}, token),
  addPasskey: (body: { token: string; name: string; credential: unknown; password?: string; code?: string }, token: string) =>
    api.post<PasskeyInfo>('/auth/passkeys', body, token),
  renamePasskey: (id: string, name: string, token: string) => api.patch<PasskeyInfo>(`/auth/passkeys/${encodeURIComponent(id)}`, { name }, token),
  removePasskey: (id: string, token: string) => api.delete<{ removed: boolean }>(`/auth/passkeys/${encodeURIComponent(id)}`, token),
  twoFactorPasskeyOptions: (challengeToken: string) =>
    api.post<{ token: string; options: RequestOptions }>('/auth/2fa/passkey/options', { challengeToken }),
  verifyTwoFactorPasskey: (challengeToken: string, token: string, credential: unknown) =>
    api.post<AuthData>('/auth/2fa/passkey/verify', { challengeToken, token, credential }),
  passkeyLoginOptions: () => api.post<{ token: string; options: RequestOptions }>('/auth/passkey/login/options', {}),
  passkeyLogin: (token: string, credential: unknown) => api.post<AuthData>('/auth/passkey/login', { token, credential }),
  /** The workspace single sign-on for an email's domain, if any (AUT-177). */
  ssoDiscover: (email: string) => api.post<{ slug: string; name: string; startUrl: string } | null>('/auth/sso/discover', { email }),

  microsoftSso: (code: string, redirectUri?: string, state?: string) =>
    api.post<AuthData | { twoFactorRequired: true; challengeToken: string }>('/auth/sso/microsoft', { code, redirectUri, state }),

  microsoftSsoAuthorizeUrl: (redirectUri?: string) => {
    const q = redirectUri ? `?${new URLSearchParams({ redirectUri }).toString()}` : '';
    return api.get<{ url: string; state: string }>(`/auth/sso/microsoft/url${q}`);
  },

  /** Exchange one-time OAuth redirect code for access + refresh tokens. */
  oauthExchange: (code: string) =>
    // Two-factor on: a challenge to answer with the authenticator code instead of tokens (AUT-170).
    api.post<{ tokens: AuthData['tokens'] } | { twoFactorRequired: true; challengeToken: string }>('/auth/oauth/exchange', { code }),

  refresh: (refreshToken: string) =>
    api.post<AuthData>('/auth/refresh', { refreshToken }),
  /** End this device's session on the server (AUT-76). */
  logout: (refreshToken: string) => api.post<unknown>('/auth/logout', { refreshToken }),

  me: (token: string) =>
    api.get<{ user: AuthUser }>('/auth/me', token),

  updateProfile: (data: { name?: string; avatarUrl?: string }, token: string) =>
    api.patch<{ user: AuthUser }>('/auth/me', data, token),

  changePassword: (currentPassword: string, newPassword: string, token: string) =>
    api.patch<{ user: AuthUser; signedOutSessions?: number }>('/auth/me/password', { currentPassword, newPassword }, token),
  setPassword: (newPassword: string, token: string, currentPassword?: string) =>
    api.post<{ user: AuthUser; signedOutSessions?: number }>(
      '/auth/set-password',
      { newPassword, ...(currentPassword ? { currentPassword } : {}) },
      token
    ),

  forgotPassword: (email: string) =>
    api.post<{ message?: string }>('/auth/forgot-password', { email }),

  resetPassword: (token: string, newPassword: string) =>
    api.post<AuthData>('/auth/reset-password', { token, newPassword }),

  ideApprove: (sid: string, token: string) =>
    api.post<{ code: string; redirectUri: string; state: string }>('/auth/ide/approve', { sid }, token),
};

export interface TaskflowOrganizationDetail {
  organization: {
    _id: string;
    id?: string;
    name: string;
    slug: string;
    description?: string;
    status?: string;
    createdAt?: string;
  };
  members: Array<{
    _id: string;
    role: string;
    status: string;
    user?: { _id: string; name: string; email: string; enabled?: boolean };
    joinedAt?: string;
    lastActiveAt?: string;
    isOwner?: boolean;
    ownershipOffered?: boolean;
  }>;
}

/** What removing a workspace member also changed (AUT-374). */
export type MemberRemoval = {
  removed: boolean;
  projectMemberships?: number;
  projectInvitations?: number;
  bookingsEnded?: number;
  newLeadFor?: Array<{ id: string; key: string; name: string }>;
};

export const organizationsApi = {
  list: (token: string) =>
    api.get<{ organizations: TaskflowOrganizationSummary[] }>('/organizations', token),
  create: (body: { name: string; description?: string }, token: string) =>
    api.post<{ organization: unknown }>('/organizations', body, token),
  get: (id: string, token: string) =>
    api.get<TaskflowOrganizationDetail>(`/organizations/${id}`, token),
  switch: (id: string, token: string) =>
    api.post<AuthData>(`/organizations/${id}/switch`, {}, token),
  listMembers: (id: string, token: string) =>
    api.get<{ members: TaskflowOrganizationDetail['members'] }>(`/organizations/${id}/members`, token),
  inviteMember: (id: string, body: { email: string; role?: 'org_admin' | 'org_member' }, token: string) =>
    api.post<{ member: unknown }>(`/organizations/${id}/members`, body, token),
  updateMemberRole: (orgId: string, userId: string, body: { role: 'org_admin' | 'org_member' }, token: string) =>
    api.patch<{ member: unknown }>(`/organizations/${orgId}/members/${userId}`, body, token),
  update: (
    id: string,
    body: { name?: string; description?: string; status?: 'active' | 'archived'; slug?: string; logoUrl?: string | null; seatLimit?: number | null },
    token: string
  ) => api.patch<{ organization: unknown }>(`/organizations/${id}`, body, token),
  /** Also removes their project memberships and ends their bookings; the projects they lead need a new lead (AUT-374). */
  removeMember: (orgId: string, userId: string, token: string, newLeadId?: string) =>
    api.delete<MemberRemoval>(`/organizations/${orgId}/members/${userId}${newLeadId ? `?newLeadId=${encodeURIComponent(newLeadId)}` : ''}`, token),
  /** Workspaces that invited me and that I haven't answered (AUT-342). */
  myInvitations: (token: string) =>
    api.get<{ invitations: Array<{ id: string; name: string; logoUrl?: string; invitedAt?: string }> }>('/organizations/invitations', token),
  answerInvitation: (orgId: string, accept: boolean, token: string) =>
    api.post<{ accepted: boolean }>(`/organizations/invitations/${orgId}/${accept ? 'accept' : 'decline'}`, {}, token),
  seats: (orgId: string, token: string) =>
    api.get<{ used: number; limit: number | null; server: { used: number; limit: number | null } }>(`/organizations/${orgId}/seats`, token),
  /** Members (AUT-346). */
  setSuspended: (orgId: string, userId: string, suspended: boolean, token: string) =>
    api.post<{ suspended: boolean }>(`/organizations/${orgId}/members/${userId}/${suspended ? 'suspend' : 'reactivate'}`, {}, token),
  offerOwnership: (orgId: string, userId: string, token: string) => api.post<{ offered: boolean }>(`/organizations/${orgId}/owner/offer`, { userId }, token),
  answerOwnership: (orgId: string, accept: boolean, token: string) =>
    api.post<{ accepted: boolean }>(`/organizations/${orgId}/owner/${accept ? 'accept' : 'decline'}`, {}, token),
  /** Owner only (AUT-345): export the workspace, and delete it after 30 days. */
  requestExport: (id: string, token: string) => api.post<WorkspaceExportRow>(`/organizations/${id}/exports`, {}, token),
  listExports: (id: string, token: string) => api.get<WorkspaceExportRow[]>(`/organizations/${id}/exports`, token),
  downloadExport: async (id: string, exportId: string, token: string) => {
    const res = await fetch(`${API_BASE}/organizations/${id}/exports/${exportId}/file`, { headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      return { success: false, message: (json as ApiResponse).message || res.statusText };
    }
    const blob = await res.blob();
    const filename = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] ?? 'workspace-export.zip';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    return { success: true };
  },
  requestDelete: (id: string, body: { confirmName: string; code: string }, token: string) =>
    api.post<{ deletionScheduledFor: string }>(`/organizations/${id}/delete`, body, token),
  cancelDelete: (id: string, token: string) => api.post<{ cancelled: boolean }>(`/organizations/${id}/delete/cancel`, {}, token),
};

/** Email invitations to a workspace (AUT-348). */
export interface WorkspaceInvitationRow {
  _id: string;
  email: string;
  role: 'org_admin' | 'org_member';
  status: 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';
  expiresAt: string;
  createdAt: string;
  sentCount?: number;
}
export const workspaceInvitationsApi = {
  send: (orgId: string, body: { email: string; role?: 'org_admin' | 'org_member' }, token: string) =>
    api.post<WorkspaceInvitationRow>(`/organizations/${orgId}/invitations`, body, token),
  list: (orgId: string, token: string) => api.get<WorkspaceInvitationRow[]>(`/organizations/${orgId}/invitations`, token),
  resend: (orgId: string, id: string, token: string) => api.post(`/organizations/${orgId}/invitations/${id}/resend`, {}, token),
  revoke: (orgId: string, id: string, token: string) => api.post(`/organizations/${orgId}/invitations/${id}/revoke`, {}, token),
  describe: (linkToken: string) =>
    api.get<{ workspaceName: string; logoUrl?: string; inviterName: string; email: string; hasAccount: boolean; expiresAt: string }>(`/workspace-invitations/${encodeURIComponent(linkToken)}`),
  signUp: (linkToken: string, body: { name: string; password: string }) =>
    api.post<{ userId: string; email: string }>(`/workspace-invitations/${encodeURIComponent(linkToken)}/sign-up`, body),
  accept: (linkToken: string, token: string) => api.post<{ workspaceId: string }>(`/workspace-invitations/${encodeURIComponent(linkToken)}/accept`, {}, token),
  decline: (linkToken: string, token: string) => api.post(`/workspace-invitations/${encodeURIComponent(linkToken)}/decline`, {}, token),
};

export interface WorkspaceExportRow {
  _id: string;
  status: 'pending' | 'ready' | 'failed';
  size?: number;
  records?: number;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

/* Projects */
export interface ProjectStatus {
  id: string;
  name: string;
  order: number;
  isClosed?: boolean;
  icon?: string;
  color?: string;
  fontColor?: string;
  /** Work lane id when status represents in-progress work (dev, qa, etc.) */
  userInLane?: string;
}

export type ProjectRuleTrigger =
  | 'issue.created'
  | 'issue.updated'
  | 'estimate.submitted'
  | 'worklog.creating'
  | 'comment.creating';

export interface ProjectRule {
  id: string;
  name: string;
  enabled: boolean;
  order: number;
  mode: 'log' | 'enforce';
  trigger: ProjectRuleTrigger;
  conditions: Array<{ field: string; op: string; value?: unknown }>;
  actions: Array<Record<string, unknown>>;
}

export interface StageEstimate {
  _id: string;
  issue: string;
  project: string;
  laneId: string;
  statusId?: string;
  assigneeId?: { _id: string; name: string; email?: string } | string;
  minutes: number;
  state: 'pending' | 'approved' | 'rejected';
  submittedBy?: { _id: string; name: string; email?: string };
  reviewedBy?: { _id: string; name: string; email?: string };
  reviewedAt?: string;
  rejectNote?: string;
  forceApproveNote?: string;
  createdAt?: string;
}

export interface EstimateSummary {
  issueId: string;
  byLane: Record<string, { pending: number; approved: number; rejected: number; entries: StageEstimate[] }>;
  rollup: {
    byLane: Record<string, number>;
    totalApprovedMinutes: number;
    totalPendingMinutes: number;
    fromChildren: boolean;
    leafCount: number;
  };
  hasPending: boolean;
}

export interface ProjectIssueType {
  id: string;
  name: string;
  order: number;
  icon?: string;
  color?: string;
  fontColor?: string;
}

export interface ProjectPriority {
  id: string;
  name: string;
  order: number;
  icon?: string;
  color?: string;
  fontColor?: string;
}

export type CustomFieldType = 'text' | 'number' | 'date' | 'select' | 'multiselect' | 'user' | 'formula';

export interface ProjectCustomField {
  id: string;
  key: string;
  label: string;
  fieldType: CustomFieldType;
  required: boolean;
  options?: string[];
  order: number;
  formula?: string;
}

export interface FieldSchemeRule {
  fieldKey: string;
  visible: boolean;
  required?: boolean;
}

export interface FieldScheme {
  issueTypeId: string;
  rules: FieldSchemeRule[];
}

export interface ResolvedCustomField extends ProjectCustomField {
  visible: boolean;
  effectiveRequired: boolean;
  readOnly: boolean;
  computedValue?: number | null;
}

export type ProjectVersionStatus = 'unreleased' | 'released' | 'archived';

export interface ProjectVersion {
  id: string;
  name: string;
  description?: string;
  releaseDate?: string; // ISO date
  status: ProjectVersionStatus;
  order: number;
  /** Environment ids this version is mapped to */
  mappedEnvironmentIds?: string[];
  releasedAtByEnvironment?: Record<string, string>;
  releaseNotesByEnvironment?: Record<string, string>;
  /** Number of issues with fixVersion set to this version (set by API when loading project) */
  issueCount?: number;
}

export interface ProjectEnvironment {
  id: string;
  name: string;
  order: number;
}

export interface ProjectReleaseRule {
  environmentId: string;
  statusName: string;
  assigneeId?: string;
  notifyUserIds?: string[];
  notifyChannels?: ('email' | 'in_app' | 'third_party')[];
}

export interface Project {
  _id: string;
  name: string;
  key: string;
  description?: string;
  lead?: { _id: string; name: string; email: string };
  statuses?: ProjectStatus[];
  /** Status id new issues start in; when unset, the first open status (AUT-72). */
  defaultStatusId?: string | null;
  issueTypes?: ProjectIssueType[];
  priorities?: ProjectPriority[];
  customFields?: ProjectCustomField[];
  fieldSchemes?: FieldScheme[];
  versions?: ProjectVersion[];
  environments?: ProjectEnvironment[];
  releaseRules?: ProjectReleaseRule[];
  estimateApprovalEnabled?: boolean;
  rulesEnforcementMode?: 'log' | 'enforce';
  projectRules?: ProjectRule[];
  githubRepo?: string | null;
  /** Days a deleted issue stays in the trash (AUT-121). */
  issueTrashDays?: number;
  githubMergedStatus?: string | null;
  /** Archived projects are read-only and hidden from lists and pickers by default (AUT-122). */
  archived?: boolean;
  archivedAt?: string | null;
  archivedBy?: { _id: string; name: string } | string | null;
  createdAt?: string;
  /** Set on list response: user has project:edit in this project */
  canEdit?: boolean;
  /** Set on list response: user has project:delete in this project */
  canDelete?: boolean;
  crmAccountId?: string;
  orgId?: string;
  /** Schedule and budget (AUT-126). */
  startDate?: string | null;
  targetEndDate?: string | null;
  phase?: string | null;
  budgetHours?: number | null;
  budgetAmount?: number | null;
  budgetCurrency?: string | null;
}

/** A starting point for new issues of a type (AUT-129). */
export interface IssueTemplate {
  _id: string;
  name: string;
  issueType: string | null;
  isDefault: boolean;
  title?: string;
  description: string;
  checklist: string[];
  labels: string[];
  priority?: string | null;
  storyPoints?: number | null;
  timeEstimateMinutes?: number | null;
  customFieldValues: Record<string, unknown>;
}
export type IssueTemplateInput = Partial<Omit<IssueTemplate, '_id' | 'title'>> & { title?: string | null };

export interface RecurrenceRule {
  frequency: 'daily' | 'weekly' | 'monthly' | 'cron';
  interval?: number;
  weekdays?: number[];
  monthDay?: number;
  time?: string;
  cron?: string;
  timeZone?: string;
}

/** A series that makes an issue on a schedule (AUT-129). */
export interface RecurringIssueSeries {
  _id: string;
  fields: { title: string; description?: string; type?: string; priority?: string; assignee?: string | null; labels?: string[]; checklist?: string[]; template?: string | null };
  dueOffsetDays: number | null;
  rule: RecurrenceRule;
  startDate: string;
  endDate: string | null;
  status: 'active' | 'paused' | 'stopped' | 'ended';
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdCount: number;
  createdBy?: { _id: string; name: string } | string;
  upcoming: string[];
  history: Array<{ at: string; by: { _id: string; name: string } | null; action: string; note?: string; issueKey?: string }>;
}
export type RecurringIssueInput = Partial<Pick<RecurringIssueSeries, 'fields' | 'dueOffsetDays' | 'rule' | 'endDate'>> & { startDate?: string };

export interface FlowReportParams {
  from?: string;
  to?: string;
  board?: string;
  type?: string[];
  label?: string[];
  assignee?: string[];
}

type Percentiles = { p50: number | null; p85: number | null; p95: number | null; count: number };

/** Cumulative flow, cycle and lead time, throughput and ageing work in progress (AUT-128). */
export interface FlowReport {
  project: { id: string; name: string; key: string };
  board: { id: string; name: string | null } | null;
  from: string;
  to: string;
  statuses: Array<{ name: string; closed: boolean; started: boolean; color?: string }>;
  cumulativeFlow: Array<{ date: string; counts: Record<string, number> }>;
  cycleTime: Percentiles;
  leadTime: Percentiles;
  finished: Array<{ key: string; title: string; type: string; doneAt: string; leadDays: number; cycleDays: number | null }>;
  throughput: Array<{ weekStart: string; done: number }>;
  ageingWip: Array<{ key: string; title: string; type: string; status: string; assignee: string | null; daysInStatus: number; daysSinceStart: number; beyondP85: boolean }>;
}

/** A project's schedule and budget against actuals (AUT-126). Cost fields only for people who may see cost. */
export interface ProjectPlan {
  startDate: string | null;
  targetEndDate: string | null;
  phase: string | null;
  budgetHours: number | null;
  budgetAmount: number | null;
  budgetCurrency: string | null;
  loggedHours: number;
  hoursBurnPct: number | null;
  cost?: number;
  moneyBurnPct?: number | null;
  unratedHours?: number;
  remainingHours: number;
  openIssues: number;
  unestimatedOpen: number;
  hoursPerDay: number;
  forecastFinish: string | null;
  forecastSlipDays: number | null;
  daysLate: number | null;
  late: boolean;
  overBudget: boolean;
  planHealth: 'ok' | 'at_risk' | 'off_track' | null;
  phases: string[];
  costVisible: boolean;
  history: Array<{
    at: string;
    by: { id: string; name: string } | null;
    changes: Array<{ field: string; from: string | number | null; to: string | number | null }>;
    reason: string | null;
  }>;
}

export type ProjectPlanInput = Partial<{
  startDate: string | null;
  targetEndDate: string | null;
  phase: string | null;
  budgetHours: number | null;
  budgetAmount: number | null;
  budgetCurrency: string | null;
  reason: string;
}>;

/** The plan figures the PM overview gives each project (AUT-126). */
export interface OverviewProjectPlan {
  startDate: string | null;
  targetEndDate: string | null;
  phase: string | null;
  budgetHours: number | null;
  hasMoneyBudget: boolean;
  loggedHours: number;
  hoursBurnPct: number | null;
  remainingHours: number;
  forecastFinish: string | null;
  forecastSlipDays: number | null;
  daysLate: number | null;
  late: boolean;
  overBudget: boolean;
  planHealth: 'ok' | 'at_risk' | 'off_track' | null;
}

/** When status reports are drafted for a project, and who hears about it (AUT-103). */
export interface StatusReportSchedule {
  frequency: 'off' | 'weekly' | 'monthly';
  weekday: number;
  monthDay: number;
  shareWithCustomer: boolean;
  emailCustomer: boolean;
  /** Empty = the project lead. */
  reminderUserIds: string[];
  nextDue: string | null;
  /** Customers linked to the project, who can see shared reports. */
  customerOrgs: number;
}

export interface ProjectMember {
  _id: string;
  project: string;
  user: { _id: string; name: string; email: string; avatarUrl?: string };
  designationId?: ProjectDesignation | string;
  permissions?: string[];
  createdAt?: string;
}

export interface ProjectDesignation {
  _id: string;
  name: string;
  code: string;
  projectId: string;
  permissions: string[];
  isSystem: boolean;
  createdAt: string;
}

export interface ProjectInvitation {
  _id: string;
  project: string;
  user: { _id: string; name: string; email: string };
  invitedBy: { _id: string; name: string };
  status: string;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ProjectTemplate {
  _id: string;
  name: string;
  description?: string;
  statuses?: Array<{ id: string; name: string; order: number; isClosed?: boolean; icon?: string; color?: string; fontColor?: string; userInLane?: string }>;
  issueTypes?: Array<{ id: string; name: string; order: number; icon?: string; color?: string; fontColor?: string }>;
  priorities?: Array<{ id: string; name: string; order: number; icon?: string; color?: string; fontColor?: string }>;
  customFields?: ProjectCustomField[];
  fieldSchemes?: FieldScheme[];
  projectRules?: ProjectRule[];
  estimateApprovalEnabled?: boolean;
  rulesEnforcementMode?: 'log' | 'enforce';
  isLibrary?: boolean;
  currentVersion?: number;
}

export interface ProjectTemplateVersion {
  _id: string;
  templateId: string;
  version: number;
  changelog?: string;
  createdAt: string;
}

/* In-app notifications */
export interface InAppNotification {
  _id: string;
  userId?: string;
  toUser?: string;
  type: string;
  title: string;
  body?: string;
  link?: string | null;
  url?: string;
  isRead?: boolean;
  readAt?: string | null;
  metadata?: Record<string, unknown>;
  meta?: Record<string, unknown>;
  createdAt: string;
}

export type NotificationMethod =
  | 'in_app'
  | 'push'
  | 'email'
  | 'sms'
  | 'whatsapp'
  | 'discord'
  | 'slack'
  | 'teams'
  | 'telegram';
export type NotificationMethodAvailability = Record<NotificationMethod, { enabled: boolean; reason?: string }>;
export type NotificationPreferenceRow = {
  eventKey: string;
  methods: Record<NotificationMethod, boolean>;
};
export type NotificationEventDescriptor = { key: string; label: string; description: string };
/** A person's own numbers and chat ids: SMS, WhatsApp and direct chat messages go only there (AUT-438). */
export type NotificationContacts = {
  phone: string;
  phoneE164: string;
  whatsapp: string;
  whatsappE164: string;
  slackUserId: string;
  telegramChatId: string;
};
export type ChatProvider = 'slack' | 'teams' | 'telegram' | 'discord';
export type WorkspaceChatChannel = { connected: boolean; secretLast4: string | null; target: string; events: string[] };
export type WorkspaceChatSettings = {
  canEdit: boolean;
  allowed: Record<ChatProvider, boolean>;
  destinations: Record<ChatProvider, WorkspaceChatChannel>;
};
export type WorkspaceChatUpdate = Partial<Record<ChatProvider, { secret?: string; target?: string; events?: string[]; disconnect?: boolean }>>;

export const notificationsApi = {
  list: (params: { page?: number; limit?: number; unreadOnly?: boolean }, token: string) => {
    const q = new URLSearchParams();
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    if (params.unreadOnly) q.set('unreadOnly', 'true');
    return api.get<Paginated<InAppNotification>>(`/notifications?${q.toString()}`, token);
  },
  unreadCount: (token: string) =>
    api.get<{ unread: number }>(`/notifications/unread-count`, token),
  markRead: (id: string, token: string) =>
    api.patch<InAppNotification>(`/notifications/${id}/read`, {}, token),
  markAllRead: (token: string) =>
    api.patch<{ updated: number }>(`/notifications/read-all`, {}, token),
  getPreferences: (token: string) =>
    request<{
      availableMethods: NotificationMethodAvailability;
      events: NotificationEventDescriptor[];
      matrix: NotificationPreferenceRow[];
      contacts?: NotificationContacts;
    }>('/notifications/preferences', { method: 'GET', token, cache: 'no-store' }),
  updatePreferences: (
    matrix: Array<{ eventKey: string; methods: Partial<Record<NotificationMethod, boolean>> }>,
    token: string
  ) =>
    api.put<{
      availableMethods: NotificationMethodAvailability;
      events: NotificationEventDescriptor[];
      matrix: NotificationPreferenceRow[];
      contacts?: NotificationContacts;
    }>(`/notifications/preferences`, { matrix }, token),
  /** Saves only the person's own contacts (AUT-438). */
  updateContacts: (contacts: Partial<Omit<NotificationContacts, 'phoneE164' | 'whatsappE164'>>, token: string) =>
    api.put<{ contacts?: NotificationContacts }>(`/notifications/preferences`, { matrix: [], contacts }, token),
  /** The active workspace's own chat destinations (AUT-438). */
  getWorkspaceChat: (token: string) =>
    request<WorkspaceChatSettings>('/notifications/workspace-chat', { method: 'GET', token, cache: 'no-store' }),
  updateWorkspaceChat: (body: WorkspaceChatUpdate, token: string) =>
    api.put<WorkspaceChatSettings>(`/notifications/workspace-chat`, body, token),
};

export type ProjectArchivedFilter = 'exclude' | 'include' | 'only';
export type ProjectArchiveState = { id: string; archived: boolean; archivedAt: string | null; archivedBy: string | null };

/** The light shape of a project the server sends with fields=summary (AUT-284, AUT-370). */
export type ProjectSummary = Pick<Project, '_id' | 'key' | 'name' | 'description' | 'lead' | 'archived' | 'archivedAt' | 'archivedBy' | 'createdAt'>;

/** Every page of projects, up to 5,000. */
async function listEveryProject<T>(token: string, archived: ProjectArchivedFilter, extra: string): Promise<ApiResponse<Paginated<T> & { archivedTotal?: number }>> {
  const all: T[] = [];
  let first: (Paginated<T> & { archivedTotal?: number }) | undefined;
  for (let page = 1; page <= 50; page += 1) {
    const res = await api.get<Paginated<T> & { archivedTotal?: number }>(`/projects?page=${page}&limit=100${archived === 'exclude' ? '' : `&archived=${archived}`}${extra}`, token);
    if (!res.success || !res.data) return page === 1 ? res : { success: true, data: { ...first!, data: all, page: 1, limit: all.length, totalPages: 1 } };
    first ??= res.data;
    all.push(...res.data.data);
    if (page >= res.data.totalPages || res.data.data.length === 0) break;
  }
  return { success: true, data: { ...first!, data: all, total: first?.total ?? all.length, page: 1, limit: all.length, totalPages: 1 } };
}

export const projectsApi = {
  /** Archived projects (AUT-122) are left out unless `archived` is 'include' or 'only'. */
  list: (page = 1, limit = 20, token: string, archived: ProjectArchivedFilter = 'exclude') =>
    api.get<Paginated<Project> & { archivedTotal?: number }>(`/projects?page=${page}&limit=${limit}${archived === 'exclude' ? '' : `&archived=${archived}`}`, token),
  /**
   * Every project the user can list, all pages (the API sends at most 100 at a time), for pickers and filters
   * that used to stop at page 1 (AUT-284). Same answer shape as list(), with every project in data.data.
   */
  listAll: (token: string, archived: ProjectArchivedFilter = 'exclude') => listEveryProject<Project>(token, archived, ''),
  /** Every project in the light shape (key, name, lead, archive state), for pickers and filters (AUT-370). */
  listAllSummary: (token: string, archived: ProjectArchivedFilter = 'exclude') => listEveryProject<ProjectSummary>(token, archived, '&fields=summary'),
  get: (id: string, token: string) => api.get<Project>(`/projects/${id}`, token),
  /** Schedule, phase and budget against actuals, with the change history (AUT-126). */
  getPlan: (id: string, token: string) => api.get<ProjectPlan>(`/projects/${id}/plan`, token),
  /** Changing dates or a budget that is already set needs a reason. */
  updatePlan: (id: string, body: ProjectPlanInput, token: string) =>
    api.patch<{ changed: boolean; plan: ProjectPlan }>(`/projects/${id}/plan`, body, token),
  getPhases: (token: string) => api.get<string[]>('/projects/phases', token),
  /** Issue templates and recurring issues (AUT-129). */
  listIssueTemplates: (id: string, token: string) => api.get<IssueTemplate[]>(`/projects/${id}/issue-templates`, token),
  createIssueTemplate: (id: string, body: IssueTemplateInput, token: string) => api.post<IssueTemplate>(`/projects/${id}/issue-templates`, body, token),
  updateIssueTemplate: (id: string, templateId: string, body: IssueTemplateInput, token: string) =>
    api.patch<IssueTemplate>(`/projects/${id}/issue-templates/${templateId}`, body, token),
  deleteIssueTemplate: (id: string, templateId: string, token: string) => api.delete(`/projects/${id}/issue-templates/${templateId}`, token),
  listRecurringIssues: (id: string, token: string) => api.get<RecurringIssueSeries[]>(`/projects/${id}/recurring-issues`, token),
  createRecurringIssue: (id: string, body: RecurringIssueInput, token: string) => api.post<RecurringIssueSeries>(`/projects/${id}/recurring-issues`, body, token),
  updateRecurringIssue: (id: string, seriesId: string, body: RecurringIssueInput, token: string) =>
    api.patch<RecurringIssueSeries>(`/projects/${id}/recurring-issues/${seriesId}`, body, token),
  setRecurringIssueState: (id: string, seriesId: string, action: 'pause' | 'resume' | 'stop', token: string, note?: string) =>
    api.post<RecurringIssueSeries>(`/projects/${id}/recurring-issues/${seriesId}/${action}`, note ? { note } : {}, token),
  /** Kanban flow reports (AUT-128). */
  getFlowReport: (id: string, params: FlowReportParams, token: string) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v) ? v.length : v) q.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const qs = q.toString();
    return api.get<FlowReport>(`/projects/${id}/flow-report${qs ? `?${qs}` : ''}`, token);
  },
  setPhases: (phases: string[], token: string) => api.put<string[]>('/projects/phases', { phases }, token),
  /** Archive (read-only, hidden from lists and pickers) or restore a project. Needs project settings permission. */
  archive: (id: string, token: string) => api.post<ProjectArchiveState>(`/projects/${id}/archive`, {}, token),
  restore: (id: string, token: string) => api.post<ProjectArchiveState>(`/projects/${id}/restore`, {}, token),
  getMyPermissions: (projectId: string, token: string) =>
    api.get<{ permissions: string[]; archived?: boolean }>(`/projects/${projectId}/my-permissions`, token),
  create: (body: { name: string; key: string; description?: string; lead: string; templateId?: string; designationTemplateIds?: string[] }, token: string) =>
    api.post<Project>('/projects', body, token),
  update: (
    id: string,
    body: Partial<{
      name: string;
      key: string;
      description: string;
      lead: string;
      /** Replaces statuses, issueTypes, and priorities from this template when set. */
      templateId: string;
      statuses: ProjectStatus[];
      defaultStatusId: string | null;
      issueTypes: ProjectIssueType[];
      priorities: ProjectPriority[];
      customFields: ProjectCustomField[];
      fieldSchemes: FieldScheme[];
      versions: ProjectVersion[];
      environments: ProjectEnvironment[];
      releaseRules: ProjectReleaseRule[];
      projectRules: ProjectRule[];
      estimateApprovalEnabled: boolean;
      rulesEnforcementMode: 'log' | 'enforce';
      githubRepo: string;
      githubMergedStatus: string;
      issueTrashDays: number;
    }>,
    token: string
  ) => api.patch<Project>(`/projects/${id}`, body, token),
  delete: (id: string, token: string) => api.delete(`/projects/${id}`, token),
  saveSettingsTemplate: (projectId: string, body: { name: string; description?: string }, token: string) =>
    api.post<ProjectTemplate>(`/projects/${projectId}/save-settings-template`, body, token),
  releaseVersion: (projectId: string, versionId: string, environmentId: string, token: string, issueIds?: string[]) =>
    api.post<{ releaseNotes: string; version: ProjectVersion; updatedCount: number }>(
      `/projects/${projectId}/versions/release`,
      { versionId, environmentId, issueIds },
      token
    ),
  getMembers: (projectId: string, token: string) =>
    api.get<ProjectMember[]>(`/projects/${projectId}/members`, token),
  getInvitations: (projectId: string, token: string) =>
    api.get<ProjectInvitation[]>(`/projects/${projectId}/invitations`, token),
  inviteMember: (projectId: string, body: { email: string; designationId?: string }, token: string) =>
    api.post<unknown>(`/projects/${projectId}/invite`, body, token),
  updateMember: (projectId: string, memberId: string, body: { designationId: string }, token: string) =>
    api.patch<ProjectMember>(`/projects/${projectId}/members/${memberId}`, body, token),
  removeMember: (projectId: string, memberId: string, token: string) =>
    api.delete(`/projects/${projectId}/members/${memberId}`, token),
  cancelInvitation: (projectId: string, invitationId: string, token: string) =>
    api.delete(`/projects/${projectId}/invitations/${invitationId}`, token),

  // Designations
  listDesignations: (projectId: string, token: string) =>
    api.get<ProjectDesignation[]>(`/projects/${projectId}/designations`, token),
  createDesignation: (projectId: string, body: { name: string; permissions: string[] }, token: string) =>
    api.post<ProjectDesignation>(`/projects/${projectId}/designations`, body, token),
  updateDesignation: (projectId: string, id: string, body: { name?: string; permissions?: string[] }, token: string) =>
    api.patch<ProjectDesignation>(`/projects/${projectId}/designations/${id}`, body, token),
  deleteDesignation: (projectId: string, id: string, token: string) =>
    api.delete(`/projects/${projectId}/designations/${id}`, token),
  /** Company templates, marked when the project already has them. */
  listDesignationTemplates: (projectId: string, token: string) =>
    api.get<Array<DesignationTemplate & { inProject: boolean }>>(`/projects/${projectId}/designations/templates`, token),
  addDesignationsFromTemplates: (projectId: string, templateIds: string[], token: string) =>
    api.post<{ added: string[] }>(`/projects/${projectId}/designations/from-templates`, { templateIds }, token),
  /** A designation for someone being invited, from their HR record (null when nothing fits). */
  suggestDesignation: (projectId: string, email: string, token: string) =>
    api.get<DesignationSuggestion | null>(`/projects/${projectId}/designations/suggest?email=${encodeURIComponent(email)}`, token),

  getTimeline: (projectId: string, token: string) =>
    api.get<ProjectTimeline>(`/projects/${projectId}/timeline`, token),

  previewReschedule: (projectId: string, body: { issueId: string; startDate?: string | null; dueDate?: string | null }, token: string) =>
    api.post<ReschedulePreview>(`/projects/${projectId}/timeline/reschedule-preview`, body, token),
  reschedule: (projectId: string, body: { issueId: string; startDate?: string | null; dueDate?: string | null; shiftDependents?: boolean }, token: string) =>
    api.post<ReschedulePreview & { shifted: number; conflicts: TimelineConflict[] }>(`/projects/${projectId}/timeline/reschedule`, body, token),
  snapshotTimelineBaseline: (projectId: string, token: string) =>
    api.post<{ updated: number }>(`/projects/${projectId}/timeline/baseline`, {}, token),

  getLinkGraph: (
    projectId: string,
    token: string,
    params?: { linkTypes?: string; centerIssueId?: string; depth?: number; includeParentEdges?: boolean }
  ) => {
    const q = new URLSearchParams();
    if (params?.linkTypes) q.set('linkTypes', params.linkTypes);
    if (params?.centerIssueId) q.set('centerIssueId', params.centerIssueId);
    if (params?.depth != null) q.set('depth', String(params.depth));
    if (params?.includeParentEdges === false) q.set('includeParentEdges', 'false');
    const qs = q.toString();
    return api.get<IssueGraphData>(`/projects/${projectId}/link-graph${qs ? `?${qs}` : ''}`, token);
  },

  startImport: (
    projectId: string,
    body: {
      source: 'ado' | 'csv' | 'jira';
      reporterEmail: string;
      dryRun?: boolean;
      skipExisting?: boolean;
      csvContent?: string;
      options?: Record<string, unknown>;
    },
    token: string
  ) =>
    api.post<{ jobId?: string; status?: string; dryRun?: boolean; preview?: unknown }>(
      `/projects/${projectId}/imports`,
      body,
      token
    ),

  getImportJob: (projectId: string, jobId: string, token: string) =>
    api.get<ImportJobStatus>(`/projects/${projectId}/imports/${jobId}`, token),

  getAdoIntegration: (projectId: string, token: string) =>
    api.get<AdoIntegrationConfig>(`/projects/${projectId}/ado-integration`, token),

  saveAdoIntegration: (
    projectId: string,
    body: {
      enabled: boolean;
      org: string;
      adoProject: string;
      pat?: string;
      statusMap?: Record<string, string>;
      typeMap?: Record<string, string>;
      defaultWorkItemType?: string;
      autoSyncEnabled?: boolean;
      autoSyncIntervalMinutes?: number;
    },
    token: string
  ) => api.put<AdoIntegrationConfig>(`/projects/${projectId}/ado-integration`, body, token),

  testAdoIntegration: (
    projectId: string,
    body: { org: string; adoProject: string; pat?: string },
    token: string
  ) =>
    api.post<{ ok: boolean; states: string[]; types: string[] }>(
      `/projects/${projectId}/ado-integration/test`,
      body,
      token
    ),

  runAdoSyncNow: (projectId: string, token: string) =>
    api.post<{
      created: number;
      updated: number;
      skippedExisting: number;
      errors: number;
      historyImported?: number;
      attachmentsImported?: number;
    }>(
      `/projects/${projectId}/ado-integration/sync`,
      {},
      token
    ),

  getResolvedCustomFields: (projectId: string, issueType: string, token: string) =>
    api.get<ResolvedCustomField[]>(
      `/projects/${projectId}/resolved-fields?issueType=${encodeURIComponent(issueType)}`,
      token
    ),

  getEstimateApprovals: (projectId: string, token: string) =>
    api.get<StageEstimate[]>(`/projects/${projectId}/estimate-approvals`, token),

  enableEstimateApproval: (projectId: string, token: string) =>
    api.post<Project>(`/projects/${projectId}/enable-estimate-approval`, {}, token),

  dryRunRules: (
    projectId: string,
    body: {
      issue: Record<string, unknown>;
      action: string;
      payload?: Record<string, unknown>;
      oldIssue?: Record<string, unknown>;
    },
    token: string
  ) => api.post<unknown>(`/projects/${projectId}/rules/dry-run`, body, token),
};

export const projectTemplatesApi = {
  list: (token: string) => api.get<ProjectTemplate[]>('/project-templates', token),
  listLibrary: (token: string) => api.get<ProjectTemplate[]>('/project-templates/library', token),
  get: (id: string, token: string) => api.get<ProjectTemplate>(`/project-templates/${id}`, token),
  listVersions: (id: string, token: string) =>
    api.get<ProjectTemplateVersion[]>(`/project-templates/${id}/versions`, token),
  restoreVersion: (id: string, version: number, token: string) =>
    api.post<ProjectTemplate>(`/project-templates/${id}/restore`, { version }, token),
  patch: (
    id: string,
    body: Partial<{
      name: string;
      description: string;
      statuses: ProjectTemplate['statuses'];
      issueTypes: ProjectTemplate['issueTypes'];
      priorities: ProjectTemplate['priorities'];
      customFields: ProjectCustomField[];
      fieldSchemes: FieldScheme[];
      isLibrary: boolean;
      changelog: string;
    }>,
    token: string
  ) => api.patch<ProjectTemplate>(`/project-templates/${id}`, body, token),
  delete: (id: string, token: string) => api.delete(`/project-templates/${id}`, token),
};

export interface Milestone {
  _id: string;
  name: string;
  dueDate?: string;
  baselineStartDate?: string;
  baselineDueDate?: string;
  status: string;
  description?: string;
}

export interface ProjectTimeline {
  range: { start: string; end: string };
  issues: Array<{
    id: string;
    key: string;
    title: string;
    type: string;
    status: string;
    parentId?: string;
    milestoneId?: string;
    fixVersionIds: string[];
    startDate?: string;
    dueDate?: string;
    baselineStartDate?: string;
    baselineDueDate?: string;
    progress: number;
  }>;
  milestones: Array<{
    id: string;
    name: string;
    dueDate?: string;
    baselineStartDate?: string;
    baselineDueDate?: string;
    status: string;
  }>;
  versions: Array<{ id: string; name: string; releaseDate?: string; order?: number }>;
  dependencies: Array<{ from: string; to: string; lagDays?: number; conflict?: boolean }>;
  parentEdges: Array<{ parentId: string; childId: string }>;
  /** Successors that start before their blockers allow (AUT-130). */
  conflicts?: TimelineConflict[];
}

export interface TimelineConflict {
  linkId: string;
  from: { id: string; key: string; end: string };
  to: { id: string; key: string; start: string };
  lagDays: number;
  earliestStart: string;
  daysEarly: number;
}

/** What moving an issue's dates does to the issues that depend on it (AUT-130). */
export interface ReschedulePreview {
  issue: { id: string; key: string; startDate: string | null; dueDate: string | null };
  shifts: Array<{ id: string; key: string; title: string; from: { startDate: string | null; dueDate: string | null }; to: { startDate: string; dueDate: string }; because: string }>;
  conflictsAfter: TimelineConflict[];
}

export interface PortfolioTimelineLane {
  projectId: string;
  projectName: string;
  projectKey: string;
  startDate?: string;
  endDate?: string;
  milestoneCount: number;
  nextMilestone?: { name: string; dueDate: string };
  nextRelease?: { name: string; releaseDate: string };
  epicCount: number;
  datedIssueCount: number;
}

export const milestonesApi = {
  list: (projectId: string, token: string) =>
    api.get<Milestone[]>(`/projects/${projectId}/milestones`, token),
  create: (projectId: string, body: { name: string; dueDate?: string; status?: string; description?: string }, token: string) =>
    api.post<Milestone>(`/projects/${projectId}/milestones`, body, token),
  update: (projectId: string, milestoneId: string, body: { name?: string; dueDate?: string; status?: string; description?: string }, token: string) =>
    api.patch<Milestone>(`/projects/${projectId}/milestones/${milestoneId}`, body, token),
  delete: (projectId: string, milestoneId: string, token: string) =>
    api.delete(`/projects/${projectId}/milestones/${milestoneId}`, token),
};

export interface Roadmap {
  _id: string;
  name: string;
  description?: string;
  startDate?: string;
  endDate?: string;
  milestoneIds?: string[];
}

export const roadmapsApi = {
  list: (projectId: string, token: string) =>
    api.get<Roadmap[]>(`/projects/${projectId}/roadmaps`, token),
  create: (projectId: string, body: { name: string; description?: string; startDate?: string; endDate?: string; milestoneIds?: string[] }, token: string) =>
    api.post<Roadmap>(`/projects/${projectId}/roadmaps`, body, token),
  update: (projectId: string, roadmapId: string, body: { name?: string; description?: string; startDate?: string; endDate?: string; milestoneIds?: string[] }, token: string) =>
    api.patch<Roadmap>(`/projects/${projectId}/roadmaps/${roadmapId}`, body, token),
  delete: (projectId: string, roadmapId: string, token: string) =>
    api.delete(`/projects/${projectId}/roadmaps/${roadmapId}`, token),
  getMilestones: (projectId: string, roadmapId: string, token: string) =>
    api.get<Milestone[]>(`/projects/${projectId}/roadmaps/${roadmapId}/milestones`, token),
};

export interface TestCase {
  _id: string;
  title: string;
  steps?: string;
  expectedResult?: string;
  status: string;
  priority: string;
  type: string;
  linkedIssueId?: { _id: string; key: string; title: string };
}

export interface TraceabilityRow {
  issueId: string;
  issueKey: string;
  issueTitle: string;
  linkedTestCases: Array<{ testCaseId: string; title: string; status: string; latestResult?: string }>;
}

export const traceabilityApi = {
  get: (projectId: string, token: string) =>
    api.get<TraceabilityRow[]>(`/projects/${projectId}/traceability`, token),
};

export const testCasesApi = {
  list: (projectId: string, token: string) =>
    api.get<TestCase[]>(`/projects/${projectId}/test-cases`, token),
  create: (projectId: string, body: { title: string; steps?: string; expectedResult?: string; status?: string; priority?: string; type?: string; linkedIssueId?: string }, token: string) =>
    api.post<TestCase>(`/projects/${projectId}/test-cases`, body, token),
  update: (projectId: string, testCaseId: string, body: Partial<TestCase>, token: string) =>
    api.patch<TestCase>(`/projects/${projectId}/test-cases/${testCaseId}`, body, token),
  delete: (projectId: string, testCaseId: string, token: string) =>
    api.delete(`/projects/${projectId}/test-cases/${testCaseId}`, token),
};

export interface TestPlan {
  _id: string;
  project: string;
  name: string;
  description?: string;
  testCaseIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TestCycle {
  _id: string;
  testPlan: string;
  name: string;
  startDate?: string;
  endDate?: string;
  status: 'draft' | 'in_progress' | 'completed';
  createdAt: string;
  updatedAt: string;
}

export type TestRunStatus = 'pending' | 'pass' | 'fail' | 'blocked' | 'skip';

export interface CycleRunItem {
  testCase: TestCase;
  run: { status: TestRunStatus; result?: string; executedAt?: string; assignee?: { name: string; email: string } };
}

export const testPlansApi = {
  list: (projectId: string, token: string) =>
    api.get<TestPlan[]>(`/projects/${projectId}/test-plans`, token),
  create: (projectId: string, body: { name: string; description?: string; testCaseIds?: string[] }, token: string) =>
    api.post<TestPlan>(`/projects/${projectId}/test-plans`, body, token),
  update: (projectId: string, planId: string, body: Partial<{ name: string; description: string; testCaseIds: string[] }>, token: string) =>
    api.patch<TestPlan>(`/projects/${projectId}/test-plans/${planId}`, body, token),
  delete: (projectId: string, planId: string, token: string) =>
    api.delete(`/projects/${projectId}/test-plans/${planId}`, token),
  listCycles: (projectId: string, planId: string, token: string) =>
    api.get<TestCycle[]>(`/projects/${projectId}/test-plans/${planId}/cycles`, token),
  createCycle: (projectId: string, planId: string, body: { name: string; startDate?: string; endDate?: string; status?: string }, token: string) =>
    api.post<TestCycle>(`/projects/${projectId}/test-plans/${planId}/cycles`, body, token),
  updateCycle: (projectId: string, planId: string, cycleId: string, body: Partial<{ name: string; startDate: string; endDate: string; status: string }>, token: string) =>
    api.patch<TestCycle>(`/projects/${projectId}/test-plans/${planId}/cycles/${cycleId}`, body, token),
  deleteCycle: (projectId: string, planId: string, cycleId: string, token: string) =>
    api.delete(`/projects/${projectId}/test-plans/${planId}/cycles/${cycleId}`, token),
  getCycleRuns: (projectId: string, planId: string, cycleId: string, token: string) =>
    api.get<CycleRunItem[]>(`/projects/${projectId}/test-plans/${planId}/cycles/${cycleId}/runs`, token),
  updateRunStatus: (projectId: string, planId: string, cycleId: string, testCaseId: string, body: { status: TestRunStatus; result?: string; assignee?: string }, token: string) =>
    api.patch(`/projects/${projectId}/test-plans/${planId}/cycles/${cycleId}/runs/${testCaseId}`, body, token),
};

export type ReportType =
  | 'issues_by_status'
  | 'issues_by_type'
  | 'issues_by_priority'
  | 'issues_by_assignee'
  | 'workload'
  | 'defects';

/** Sentinel for unassigned assignee in report filters (must match server `REPORT_UNASSIGNED`). */
export const REPORT_FILTER_UNASSIGNED = '__unassigned__';

export interface ReportFilters {
  dateFrom?: string;
  dateTo?: string;
  dateField?: 'createdAt' | 'updatedAt';
  statuses?: string[];
  priorities?: string[];
  types?: string[];
  assigneeIds?: string[];
}

export interface ReportConfig {
  filters?: ReportFilters;
  groupBy?: string;
  chartType?: 'bar' | 'pie' | 'table';
}

export interface Report {
  _id: string;
  user: string;
  project?: { _id: string; name: string; key: string };
  name: string;
  type: ReportType;
  config?: ReportConfig;
  createdAt: string;
  updatedAt: string;
}

export interface ReportExecuteResult {
  type: string;
  data?: Record<string, unknown>;
  labels?: string[];
  values?: number[];
  byStatus?: { labels: string[]; values: number[] };
  byPriority?: { labels: string[]; values: number[] };
}

export const reportsApi = {
  list: (token: string) => api.get<Report[]>(`/reports`, token),
  create: (body: { name: string; project?: string; type: ReportType; config?: Report['config'] }, token: string) =>
    api.post<Report>('/reports', body, token),
  update: (id: string, body: Partial<{ name: string; project: string | null; type: ReportType; config: Report['config'] }>, token: string) =>
    api.patch<Report>(`/reports/${id}`, body, token),
  delete: (id: string, token: string) => api.delete(`/reports/${id}`, token),
  execute: (id: string, token: string) => api.post<ReportExecuteResult>(`/reports/${id}/execute`, {}, token),
};

/* Saved Filters */
export interface SavedFilterData {
  _id: string;
  name: string;
  filters: {
    status: string[];
    assignee: string[];
    reporter: string[];
    type: string[];
    priority: string[];
    labels: string[];
    storyPoints: string[];
    hasStoryPoints?: boolean;
  };
  quickFilter: 'all' | 'my' | 'open';
  jql?: string;
  viewMode?: 'list' | 'table' | 'kanban';
  createdAt: string;
}

export const savedFiltersApi = {
  list: (projectId: string, token: string) =>
    api.get<SavedFilterData[]>(`/saved-filters?${new URLSearchParams({ project: projectId })}`, token),
  create: (
    body: {
      project: string;
      name: string;
      filters: SavedFilterData['filters'];
      quickFilter: 'all' | 'my' | 'open';
      jql?: string;
      viewMode?: 'list' | 'table' | 'kanban';
    },
    token: string
  ) => api.post<SavedFilterData>('/saved-filters', body, token),
  update: (
    id: string,
    body: Partial<{
      name: string;
      filters: SavedFilterData['filters'];
      quickFilter: 'all' | 'my' | 'open';
      jql: string | null;
      viewMode: 'list' | 'table' | 'kanban' | null;
    }>,
    token: string
  ) => api.patch<SavedFilterData>(`/saved-filters/${id}`, body, token),
  delete: (id: string, token: string) => api.delete(`/saved-filters/${id}`, token),
};

/* Dashboard */
export interface DashboardStats {
  totalIssues: number;
  issuesByStatus: Record<string, number>;
  recentIssues: Array<{
    _id: string;
    key?: string;
    title: string;
    status: string;
    project: string;
    projectName?: string;
    updatedAt: string;
  }>;
}

export interface WorkloadEntry {
  userId: string;
  userName: string;
  totalCount: number;
  openCount: number;
  doneCount: number;
  storyPoints: number;
}

export interface AuditLogEntry {
  _id: string;
  user?: { _id: string; name: string; email: string };
  action: string;
  resourceType: string;
  resourceId?: string;
  projectId?: { _id: string; name: string; key: string };
  meta?: Record<string, unknown>;
  ip?: string;
  createdAt: string;
}

export const auditLogsApi = {
  list: (params: { page?: number; limit?: number; user?: string; action?: string; resourceType?: string; projectId?: string; scope?: 'platform' }, token: string) => {
    const q = new URLSearchParams();
    if (params.scope) q.set('scope', params.scope);
    if (params.page) q.set('page', String(params.page));
    if (params.limit) q.set('limit', String(params.limit));
    if (params.user) q.set('user', params.user);
    if (params.action) q.set('action', params.action);
    if (params.resourceType) q.set('resourceType', params.resourceType);
    if (params.projectId) q.set('projectId', params.projectId);
    return api.get<{ data: AuditLogEntry[]; total: number; page: number; limit: number; totalPages: number }>(`/audit-logs?${q.toString()}`, token);
  },
  /** CSV of the same entries, with the workspace on each row (AUT-350). */
  exportCsv: async (params: { user?: string; action?: string; resourceType?: string; projectId?: string; scope?: 'platform' }, token: string) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    const res = await fetch(`${API_BASE}/audit-logs/export?${q.toString()}`, { headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` } });
    if (!res.ok) return { success: false, message: res.statusText };
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] ?? 'audit-log.csv';
    a.click();
    URL.revokeObjectURL(url);
    return { success: true };
  },
};

export interface PerformanceReportTeammate {
  _id: string;
  name: string;
}

export interface PerformanceReportRow {
  userId: string;
  userName: string;
  projectId: string;
  projectName: string;
  issueId: string;
  issueKey: string;
  issueTitle: string;
  updates: number;
  timeLoggedMinutes: number;
  estimatedMinutes: number | null;
  status: string;
}

export interface PerformanceReportTotals {
  updates: number;
  timeLoggedMinutes: number;
  estimatedMinutes: number;
}

export interface PerformanceReportChartMember {
  userId: string;
  userName: string;
  totalMinutes: number;
}

export interface PerformanceReportData {
  rows: PerformanceReportRow[];
  totals: PerformanceReportTotals;
  chartByMember: PerformanceReportChartMember[];
}

export type ProjectHealth = 'on_track' | 'at_risk' | 'off_track' | 'idle';

export interface OverviewIssueRef {
  id: string;
  key?: string;
  title: string;
  status: string;
  priority?: string;
  type?: string;
  dueDate: string | null;
  assignee: { id: string; name?: string } | null;
  project: { id: string; name?: string; key?: string };
}

/** PM dashboard overview — GET /dashboard/overview. */
export interface DashboardOverview {
  generatedAt: string;
  today: string;
  weekStart: string;
  scope: { projects: number; archivedProjects: number };
  kpis: {
    totalIssues: number;
    openIssues: number;
    overdue: number;
    dueThisWeek: number;
    unassigned: number;
    completedThisWeek: number;
    completedLastWeek: number;
    createdThisWeek: number;
    createdLastWeek: number;
    loggedHoursThisWeek: number;
    loggedHoursLastWeek: number;
    medianCycleDays: number | null;
    completionPct: number;
    activeSprints: number;
    lateMilestones: number;
  };
  trend: Array<{ weekStart: string; created: number; completed: number; loggedHours: number }>;
  byStatus: Array<{ name: string; count: number; color?: string; closed: boolean; order: number }>;
  aging: Array<{ label: string; count: number }>;
  byType: Array<{ name: string; count: number }>;
  byPriority: Array<{ name: string; count: number }>;
  projects: Array<{
    id: string;
    name: string;
    key: string;
    total: number;
    open: number;
    done: number;
    progressPct: number;
    overdue: number;
    dueSoon: number;
    unassigned: number;
    completed14: number;
    created14: number;
    lateMilestones: number;
    health: ProjectHealth;
    /** Why it has that colour, for example "Off track: 8 of 20 dated issues are overdue" (AUT-243). */
    healthReason?: string;
    /** The project's own schedule and budget, when it has any (AUT-126). */
    plan?: OverviewProjectPlan | null;
    lastActivity: string | null;
    activeSprint: { id: string; name: string; endDate: string | null; progressPct: number } | null;
    nextMilestone: { id: string; name: string; dueDate: string | null } | null;
  }>;
  sprints: Array<{
    id: string;
    name: string;
    status: string;
    project: { id: string; name?: string; key?: string };
    startDate: string | null;
    endDate: string | null;
    daysLeft: number | null;
    total: number;
    done: number;
    points: number;
    donePoints: number;
    progressPct: number;
    elapsedPct: number | null;
  }>;
  milestones: Array<{
    id: string;
    name: string;
    project: { id: string; name?: string; key?: string };
    dueDate: string | null;
    daysLeft: number | null;
    total: number;
    done: number;
    progressPct: number;
  }>;
  myWork: { open: number; overdue: number; dueThisWeek: number; completedThisWeek: number; loggedHoursThisWeek: number; items: OverviewIssueRef[] };
  attention: { overdue: OverviewIssueRef[]; unassignedDueSoon: OverviewIssueRef[] };
  team: Array<{ id: string; name: string; open: number; overdue: number; dueSoon: number; points: number; completed14: number; loggedHoursThisWeek: number }>;
  activity: Array<{
    id: string;
    at: string;
    author: string;
    action: string;
    field?: string;
    toValue?: string;
    issue: { id: string; key?: string; title: string; projectId: string; projectKey?: string };
  }>;
}

export const dashboardApi = {
  getStats: (token: string) => api.get<DashboardStats>('/dashboard/stats', token),
  getOverview: (token: string, params: { projectId?: string; weeks?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.projectId) q.set('projectId', params.projectId);
    if (params.weeks) q.set('weeks', String(params.weeks));
    const qs = q.toString();
    return api.get<DashboardOverview>(`/dashboard/overview${qs ? `?${qs}` : ''}`, token);
  },
  getPortfolio: (token: string) =>
    api.get<Array<{ projectId: string; projectName: string; projectKey: string; totalIssues: number; doneCount: number; openCount: number; progressPercent: number }>>('/dashboard/portfolio', token),
  getPortfolioTimeline: (token: string) =>
    api.get<PortfolioTimelineLane[]>('/dashboard/portfolio/timeline', token),
  getExecutive: (token: string) =>
    api.get<DashboardStats & { totalProjects: number }>('/dashboard/executive', token),
  getDefectMetrics: (token: string, projectId?: string) =>
    api.get<{ totalBugs: number; openBugs: number; closedBugs: number; byStatus: Record<string, number>; byPriority: Record<string, number>; defectDensity?: number }>(
      projectId ? `/dashboard/defect-metrics?projectId=${projectId}` : '/dashboard/defect-metrics',
      token
    ),
  getCostUsage: (token: string, projectId?: string, from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    return api.get<{ entries: Array<{ projectId: string; projectName: string; userId: string; userName: string; totalMinutes: number; totalHours: number }> }>(
      `/dashboard/cost-usage?${params}`,
      token
    );
  },
  getWorkload: (token: string, projectId?: string) =>
    api.get<{ entries: WorkloadEntry[] }>(
      projectId ? `/dashboard/workload?projectId=${encodeURIComponent(projectId)}` : '/dashboard/workload',
      token
    ),
  getEstimates: (token: string, projectId?: string) =>
    api.get<EstimatesResponse>(
      projectId ? `/dashboard/estimates?projectId=${encodeURIComponent(projectId)}` : '/dashboard/estimates',
      token
    ),
  getProjectMetrics: (token: string, projectId: string) =>
    api.get<ProjectMetricsResponse>(`/dashboard/project-metrics?projectId=${encodeURIComponent(projectId)}`, token),

  getPerformanceReportUsers: (token: string) =>
    api.get<{ users: PerformanceReportTeammate[] }>('/dashboard/performance-report/users', token),

  getPerformanceReport: (
    token: string,
    params: { userIds: string[]; from: string; to: string; projectIds?: string[] }
  ) => {
    const q = new URLSearchParams();
    q.set('from', params.from);
    q.set('to', params.to);
    if (params.userIds.length) q.set('userIds', params.userIds.join(','));
    if (params.projectIds?.length) q.set('projectIds', params.projectIds.join(','));
    return api.get<PerformanceReportData>(`/dashboard/performance-report?${q}`, token);
  },

  downloadPerformanceReportExcel: async (
    token: string,
    params: { userIds: string[]; from: string; to: string; projectIds?: string[] }
  ): Promise<{ success: boolean; message?: string }> => {
    const q = new URLSearchParams();
    q.set('from', params.from);
    q.set('to', params.to);
    if (params.userIds.length) q.set('userIds', params.userIds.join(','));
    if (params.projectIds?.length) q.set('projectIds', params.projectIds.join(','));
    const headers: HeadersInit = {
      ...taskflowOrgHeaders(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(`${API_BASE}/dashboard/performance-report/export?${q}`, { method: 'GET', headers });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      return { success: false, message: (json as ApiResponse).message || res.statusText };
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition');
    const filename =
      disposition?.match(/filename="(.+)"/)?.[1] ?? `performance_report_${params.from}_to_${params.to}.xlsx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    return { success: true };
  },
};

export interface EstimatesResponse {
  totalMinutes: number;
  byProject: Array<{ projectId: string; projectName: string; totalMinutes: number }>;
  byAssignee: Array<{ userId: string; userName: string; totalMinutes: number }>;
  remainingEstimateMinutes?: number;
  loggedMinutesOnDone?: number;
  burnRatePerDay?: number;
  expectedDeliveryDate?: string | null;
  usedDefaultBurnRate?: boolean;
  unestimatedIssuesCount?: number;
}

export interface ProjectMetricsResponse {
  issuesByType: Array<{ name: string; value: number }>;
  typeVsStatus: Array<{ type: string; status: string; count: number }>;
  projectStatuses: string[];
  movedToStatusByDate: Array<{ date: string; status: string; count: number }>;
  bugsCreatedByDate: Array<{ date: string; count: number }>;
  loggedTimeByDate: Array<{ date: string; minutes: number }>;
  totalEstimatedMinutes: number;
}

/* Users */
export interface User {
  _id: string;
  name: string;
  email: string;
  role?: string;
  roleId?: { _id: string; name: string; permissions?: string[] };
  projectCount?: number;
  createdAt?: string;
  enabled?: boolean;
  permissionOverrides?: { granted: string[]; revoked: string[] };
}

/** One person's exception to their role (AUT-99). `lastDay`: the last day it applies, YYYY-MM-DD; null = no end. */
export interface PermissionExceptionRow {
  user: { _id: string; name: string; email: string };
  permission: string;
  label: string;
  group: string;
  effect: 'grant' | 'revoke';
  reason: string;
  grantedBy: string | null;
  grantedAt: string | null;
  expiresAt: string | null;
  lastDay: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

export type InviteEmployeeChoice =
  | { mode: 'auto' }
  | { mode: 'none' }
  | { mode: 'link'; employeeId: string }
  | { mode: 'create'; employeeCode?: string; department?: string; designation?: string; joinedDate?: string; managerId?: string; level?: string };

export interface InviteUserBody {
  name: string;
  email: string;
  roleId: string;
  /** Existing accounts: also change their role (a role applies in every workspace). */
  applyRole?: boolean;
  /** Connect to an HR employee record (AUT-35). */
  employee?: InviteEmployeeChoice;
}

export interface EmployeeLinkResult {
  status: 'linked' | 'created' | 'already_linked' | 'match_found' | 'none' | 'failed';
  employeeId?: string;
  message?: string;
}

/** Successful `/auth/users/invite` response includes `inviteKind` alongside `data`. */
export type InviteUserApiResponse = ApiResponse<User> & {
  inviteKind?: 'new_user' | 'workspace_join';
  role?: { applied: boolean; requested: string; current: string; message?: string };
  employee?: EmployeeLinkResult;
};

/** A new hire waiting for a sign-in account (AUT-35). */
export interface AccountRequest {
  employeeId: string;
  name: string;
  email?: string;
  designation?: string;
  department?: string;
  joinedDate?: string;
  roleId: string | null;
  roleName: string | null;
  requestedBy: string | null;
  requestedAt: string;
}

export interface UpdateUserBody {
  name?: string;
  roleId?: string | null;
  enabled?: boolean;
  /** With enabled: false, also end their open bookings (AUT-378). */
  endBookings?: boolean;
  /** Account type; administrators only. */
  role?: 'user' | 'admin';
}

export const usersApi = {
  list: (page = 1, limit = 100, token: string) =>
    api.get<Paginated<User>>(`/auth/users?page=${page}&limit=${limit}`, token),
  get: (id: string, token: string) => api.get<User>(`/auth/users/${id}`, token),
  update: (id: string, body: UpdateUserBody, token: string) =>
    api.patch<User>(`/auth/users/${id}`, body, token),
  invite: (body: InviteUserBody, token: string) =>
    api.post<User>('/auth/users/invite', body, token) as Promise<InviteUserApiResponse>,
  exceptions: (params: { userId: string; permission: string; expiring: string }, token: string) =>
    api.get<PermissionExceptionRow[]>(`/auth/users/exceptions?${new URLSearchParams(Object.entries(params).filter(([, v]) => v))}`, token),
  reviewException: (
    userId: string,
    body: { permission: string; effect: 'grant' | 'revoke'; action: 'keep' | 'remove'; reason?: string; expiresAt?: string | null },
    token: string
  ) => api.post<PermissionExceptionRow | null>(`/auth/users/${userId}/exceptions/review`, body, token),
  updatePermissions: (id: string, overrides: { granted: string[]; revoked: string[]; reason?: string; expiresAt?: string | null }, token: string) =>
    api.patch<User>(`/auth/users/${id}/permissions`, overrides, token),
  accountRequests: (token: string) => api.get<AccountRequest[]>('/auth/users/account-requests', token),
  dismissAccountRequest: (employeeId: string, token: string) => api.post(`/auth/users/account-requests/${employeeId}/cancel`, {}, token),
};

/** Catalog entries for role / user permission pickers (matches server ALL_PERMISSIONS). */
export interface PermissionItem {
  code: string;
  label: string;
  group?: string;
}

export interface Role {
  _id: string;
  name: string;
  permissions: string[];
  /** Roles this one builds on. */
  inherits?: string[];
  code?: string;
  isSystem?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

/** Where a permission comes from (AUT-98). `because`: the permissions it comes with, when the source doesn't list it itself. */
export interface AccessSource {
  kind: string;
  label: string;
  because: Array<{ code: string; label: string }>;
}
type AccessPermission = { code: string; label: string; group: string };
export interface AccessExplanation {
  user: { _id: string; name: string };
  permission: AccessPermission;
  project: { _id: string; key: string; name: string } | null;
  allowed: boolean;
  needsProject: boolean;
  sources: AccessSource[];
  notes: string[];
}
export interface AccessProfile {
  user: { _id: string; name: string; email: string; enabled: boolean };
  project: { _id: string; key: string; name: string; member: boolean; fullAccess: boolean } | null;
  permissions: Array<AccessPermission & { sources: AccessSource[] }>;
  revoked: Array<AccessPermission & { by: string | null; stillHeld: boolean; sources: AccessSource[] }>;
}

const accessQuery = (params: Record<string, string>) => new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
export const accessApi = {
  explain: (userId: string, permission: string, projectId: string, token: string) =>
    api.get<AccessExplanation>(`/core/access/explain?${accessQuery({ userId, permission, projectId })}`, token),
  profile: (userId: string, projectId: string, token: string) => api.get<AccessProfile>(`/core/access/profile?${accessQuery({ userId, projectId })}`, token),
};

export const permissionsApi = {
  list: (token?: string) => api.get<PermissionItem[]>('/roles/permissions', token),
};

export const rolesApi = {
  templates: (token: string) =>
    api.get<Array<{ code: string; name: string; description: string; permissions: string[] }>>('/roles/templates', token),
  list: (token: string) => api.get<Role[]>('/roles', token),
  get: (id: string, token: string) => api.get<Role>(`/roles/${id}`, token),
  create: (body: { name: string; permissions: string[]; inherits?: string[] }, token: string) =>
    api.post<Role>('/roles', body, token),
  update: (id: string, body: { name?: string; permissions?: string[]; inherits?: string[] }, token: string) =>
    api.patch<Role>(`/roles/${id}`, body, token),
  delete: (id: string, token: string) => api.delete(`/roles/${id}`, token),
};

/* Inbox */
export interface InboxMessage {
  _id: string;
  toUser: string;
  type: string;
  title: string;
  body?: string;
  readAt?: string;
  createdAt: string;
  /** Present when the API returns full documents (e.g. lean with timestamps) */
  updatedAt?: string;
  meta?: {
    invitationId?: string;
    status?: string;
    url?: string;
    projectId?: string;
    versionId?: string;
    versionName?: string;
    environmentId?: string;
    environmentName?: string;
    issueCount?: number;
    permissions?: string[];
  } & Record<string, unknown>;
}

export const inboxApi = {
  list: (page = 1, limit = 50, token: string) =>
    api.get<Paginated<InboxMessage>>(`/inbox?page=${page}&limit=${limit}`, token),
  unreadCount: (token: string) => api.get<{ unread: number }>(`/inbox/unread-count`, token),
  markRead: (id: string, token: string) => api.patch<InboxMessage>(`/inbox/${id}/read`, {}, token),
};

/* Invitations (accept / decline project invites) */
export const invitationsApi = {
  accept: (invitationId: string, token: string) =>
    api.post<{ projectId: string }>(`/invitations/${invitationId}/accept`, {}, token),
  decline: (invitationId: string, token: string) =>
    api.post(`/invitations/${invitationId}/decline`, {}, token),
};

/* Push subscriptions (browser push for project invites) */
export interface PushSubscriptionJSON {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  expirationTime?: number | null;
}

export const pushApi = {
  getVapidPublicKey: (token?: string) =>
    api.get<{ vapidPublicKey: string }>('/push/vapid-public-key', token),
  subscribe: (subscription: PushSubscriptionJSON, token: string) =>
    api.post('/push-subscriptions', { subscription }, token),
  unsubscribe: (endpoint: string, token: string) =>
    api.deleteWithBody('/push-subscriptions', { endpoint }, token),
};

/* Issues */
export type IssueType = 'Bug' | 'Story' | 'Task' | 'Epic'; // legacy defaults
export type IssuePriority = string; // project-configured (e.g. Lowest, Low, Medium, High, Highest)
export type IssueStatus = 'Todo' | 'In Progress' | 'Done' | 'Backlog'; // legacy defaults

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface IssueRollup {
  issueId: string;
  issueKey: string;
  totalStoryPoints: number;
  completedStoryPoints: number;
  percentDone: number;
  childCount: number;
  directChildCount: number;
  statusBreakdown: Array<{ status: string; count: number; storyPoints: number }>;
  burndown: Array<{ date: string; remainingStoryPoints: number; ideal: number }>;
}

export interface IssueGraphNode {
  id: string;
  key: string;
  title: string;
  type: string;
  status: string;
}

export interface IssueGraphEdge {
  id: string;
  source: string;
  target: string;
  linkType: string;
  synthetic?: boolean;
}

export interface IssueGraphData {
  nodes: IssueGraphNode[];
  edges: IssueGraphEdge[];
}

export interface ImportJobStatus {
  jobId: string;
  source?: string;
  status: string;
  dryRun?: boolean;
  progress?: string;
  logs?: string[];
  result?: unknown;
  error?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AdoImportResult {
  created: number;
  updated: number;
  skippedExisting: number;
  errors: number;
  parentsSet?: number;
  linksCreated?: number;
  historyImported?: number;
  attachmentsImported?: number;
  dryRun?: boolean;
}

export interface AdoIntegrationConfig {
  enabled: boolean;
  org: string;
  adoProject: string;
  hasPat: boolean;
  statusMap: Record<string, string>;
  typeMap: Record<string, string>;
  defaultWorkItemType: string;
  webhookUrl: string;
  webhookSecret?: string;
  lastSyncedAt?: string;
  lastWebhookAt?: string;
  lastAutoSyncAt?: string;
  autoSyncEnabled?: boolean;
  autoSyncIntervalMinutes?: number;
}

export interface IssueDevLink {
  kind: 'commit' | 'pr';
  ref: string;
  url: string;
  title: string;
  author?: string;
  state?: 'open' | 'closed' | 'merged';
  at: string;
}

export interface Issue {
  _id: string;
  key?: string;
  devLinks?: IssueDevLink[];
  title: string;
  description?: string;
  type: string;
  priority: IssuePriority;
  status: string;
  assignee?: { _id: string; name: string; email: string };
  reporter?: { _id: string; name: string; email: string };
  project?: { _id: string; name: string; key: string };
  sprint?: { _id: string; name: string; status: string };
  parent?: { _id: string; key: string; title: string } | string;
  milestone?: { _id: string; name: string; dueDate?: string; status: string };
  boardColumn?: string;
  labels?: string[];
  dueDate?: string;
  startDate?: string;
  baselineStartDate?: string;
  baselineDueDate?: string;
  storyPoints?: number;
  timeEstimateMinutes?: number;
  /** Work left in minutes (AUT-127); unset = original estimate minus time logged. */
  remainingEstimateMinutes?: number | null;
  checklist?: ChecklistItem[];
  customFieldValues?: Record<string, unknown>;
  fixVersion?: string[];
  affectsVersions?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SprintHoursReport {
  points: Array<{ date: string; ideal: number; actual: number | null }>;
  originalHours: number;
  loggedHours: number;
  remainingHours: number;
  unestimated: number;
}

/** How logging time changes the remaining estimate (AUT-127). */
export type RemainingAdjust = { mode: 'auto' | 'set' | 'leave'; minutes?: number };

export interface IssueTimeTotals {
  originalMinutes: number;
  loggedMinutes: number;
  remainingMinutes: number;
  issueCount: number;
  unestimated: number;
  overEstimate: boolean;
  overByMinutes: number;
}

/** Original, logged and remaining time for an issue, and the roll-up over everything under it (AUT-127). */
export interface IssueTime {
  originalMinutes: number | null;
  loggedMinutes: number;
  remainingMinutes: number | null;
  remainingSet: boolean;
  overEstimate: boolean;
  overByMinutes: number;
  rollup: IssueTimeTotals | null;
}

/** Ticket ID: <projectKey>-<number> e.g. S20-686 */
export function getIssueKey(issue: Issue): string {
  return (
    issue.key ??
    (issue.project ? `${issue.project.key}-${issue._id.slice(-6)}` : issue._id.slice(-8))
  );
}

export const issuesApi = {
  list: (params: Record<string, string | number> & { token: string }) => {
    const { token, ...p } = params;
    const q = new URLSearchParams(p as Record<string, string>).toString();
    return api.get<Paginated<Issue>>(`/issues?${q}`, token);
  },
  getQuickFilterCounts: (token: string, projectId?: string) => {
    const q = projectId ? `?project=${projectId}` : '';
    return api.get<{
      my: number;
      open: number;
      all: number;
      myOpenLabels: Array<{ label: string; count: number }>;
      openLabels: Array<{ label: string; count: number }>;
      allLabels: Array<{ label: string; count: number }>;
    }>(`/issues/quick-filters/counts${q}`, token);
  },
  get: (id: string, token: string) => api.get<Issue>(`/issues/${id}`, token),
  /** Copy an issue in its project (AUT-125). */
  clone: (id: string, body: CloneIssueOptions, token: string) =>
    api.post<{ _id: string; key: string; cloned: number }>(`/issues/${id}/clone`, body, token),
  movePreview: (id: string, project: string, token: string) =>
    api.get<MoveIssuePreview>(`/issues/${id}/move-preview?${new URLSearchParams({ project })}`, token),
  move: (id: string, body: MoveIssueBody, token: string) =>
    api.post<{ _id: string; key: string; previousKey?: string; moved: number; project: { _id: string; key: string } }>(`/issues/${id}/move`, body, token),
  getByKey: (projectId: string, key: string, token: string) =>
    api.get<Issue>(`/issues/by-key?${new URLSearchParams({ project: projectId, key })}`, token),
  search: (projectId: string, q: string, page: number, limit: number, token: string) =>
    api.get<Paginated<Issue>>(
      `/issues/search?${new URLSearchParams({ project: projectId, q, page: String(page), limit: String(limit) })}`,
      token
    ),
  searchJql: (jql: string, page: number, limit: number, token: string) =>
    api.get<Paginated<Issue>>(
      `/issues/jql?${new URLSearchParams({ jql, page: String(page), limit: String(limit) })}`,
      token
    ),
  create: (
    body: {
      title: string;
      project: string;
      description?: string;
      type?: string;
      priority?: IssuePriority;
      status?: string;
      assignee?: string;
      sprint?: string | null;
      storyPoints?: number | null;
      parent?: string;
      milestone?: string;
      customFieldValues?: Record<string, unknown>;
      fixVersion?: string[];
      affectsVersions?: string[];
      labels?: string[];
      /** Issue template id or name (AUT-129); "none" skips the type's default. */
      template?: string;
    },
    token: string
  ) => api.post<Issue>('/issues', body, token),
  update: (
    id: string,
    body: Partial<Omit<Issue, 'assignee' | 'project' | 'reporter' | 'parent' | 'sprint' | 'milestone' | 'storyPoints'>> & {
      assignee?: string;
      dueDate?: string | null;
      startDate?: string | null;
      storyPoints?: number | null;
      timeEstimateMinutes?: number | null;
      remainingEstimateMinutes?: number | null;
      parent?: string | null;
      sprint?: string | null;
      milestone?: string | null;
      checklist?: ChecklistItem[];
      customFieldValues?: Record<string, unknown>;
      fixVersion?: string[] | null;
      affectsVersions?: string[];
      expectedUpdatedAt?: string;
      baselineStartDate?: string | null;
      baselineDueDate?: string | null;
      /** The board a move was made on, so its column limits apply (AUT-124). */
      wipBoard?: string;
    },
    token: string
  ) => api.patch<Issue & { wipWarning?: WipWarning }>(`/issues/${id}`, body, token),
  getTime: (issueId: string, token: string) => api.get<IssueTime>(`/issues/${issueId}/time`, token),
  getRollup: (issueId: string, token: string) =>
    api.get<IssueRollup>(`/issues/${issueId}/rollup`, token),
  delete: (id: string, token: string, subtasks?: SubtaskChoice) => api.delete<{ deleted: number; detached: number }>(`/issues/${id}${subtasks ? `?subtasks=${subtasks}` : ''}`, token),
  getHistory: (issueId: string, page = 1, limit = 50, token: string) =>
    api.get<Paginated<IssueHistoryItem>>(
      `/issues/${issueId}/history?page=${page}&limit=${limit}`,
      token
    ),
  getAdoHistory: (issueId: string, token: string, limit = 100) =>
    api.get<IssueAdoHistoryResponse>(
      `/issues/${issueId}/ado-history?limit=${limit}`,
      token
    ),
  getSubtasks: (issueId: string, token: string) =>
    api.get<Issue[]>(`/issues/${issueId}/subtasks`, token),
  getLinks: (issueId: string, token: string) =>
    api.get<IssueLink[]>(`/issues/${issueId}/links`, token),
  addLink: (issueId: string, data: { targetIssueId: string; linkType: string }, token: string) =>
    api.post<unknown>(`/issues/${issueId}/links`, data, token),
  removeLink: (issueId: string, linkId: string, token: string) =>
    api.delete(`/issues/${issueId}/links/${linkId}`, token),
  setLinkLag: (issueId: string, linkId: string, lagDays: number, token: string) =>
    api.patch<{ _id: string; lagDays: number }>(`/issues/${issueId}/links/${linkId}`, { lagDays }, token),
  searchGlobal: (q: string, page: number, limit: number, token: string, excludeIssueId?: string) =>
    api.get<Paginated<Issue>>(
      `/issues/search-global?${new URLSearchParams({
        q,
        page: String(page),
        limit: String(limit),
        ...(excludeIssueId ? { excludeIssueId } : {}),
      })}`,
      token
    ),
  bulkUpdate: (
    issueIds: string[],
    updates: {
      status?: string;
      assignee?: string | null;
      sprint?: string | null;
      storyPoints?: number | null;
      labels?: string[];
      type?: string;
      priority?: string;
      fixVersion?: string[] | null;
      affectsVersions?: string[];
      milestone?: string | null;
      dueDate?: string | null;
      startDate?: string | null;
      timeEstimateMinutes?: number | null;
      parent?: string | null;
    },
    token: string
  ) => api.patch<{ updated: number; errors: string[] }>('/issues/bulk', { issueIds, updates }, token),
  bulkDelete: (issueIds: string[], token: string, subtasks?: SubtaskChoice) =>
    api.deleteWithBody<{ deleted: number; detached?: number; errors: string[] }>('/issues/bulk', { issueIds, subtasks }, token),
  updateBacklogOrder: (issueIds: string[], token: string) =>
    api.put<{ updated: number }>('/issues/backlog-order', { issueIds }, token),
  /** Move an issue in its project's priority order (AUT-75): top, bottom, or right before or after another issue. */
  rank: (
    issueId: string,
    move: { position: 'top' | 'bottom' } | { before: string } | { after: string },
    token: string
  ) => api.put<{ rank: number }>(`/issues/${issueId}/rank`, move, token),
  watch: (issueId: string, token: string) => api.post(`/issues/${issueId}/watch`, {}, token),
  unwatch: (issueId: string, token: string) => api.delete(`/issues/${issueId}/watch`, token),
  getWatchers: (issueId: string, token: string) =>
    api.get<{ user: { _id: string; name: string; email: string } }[]>(`/issues/${issueId}/watchers`, token),
  getWatchingStatus: (issueId: string, token: string) =>
    api.get<{ watching: boolean }>(`/issues/${issueId}/watching`, token),
  getWatchingStatusBatch: (issueIds: string[], token: string) => {
    if (issueIds.length === 0) return Promise.resolve({ success: true, data: {} as Record<string, boolean> });
    const ids = issueIds.slice(0, 100).join(',');
    return api.get<Record<string, boolean>>(`/issues/watching-status?ids=${encodeURIComponent(ids)}`, token);
  },
  downloadExcel: async (
    params: Record<string, string>,
    token: string
  ): Promise<{ success: boolean; message?: string }> => {
    const q = new URLSearchParams(params).toString();
    const headers: HeadersInit = {
      ...taskflowOrgHeaders(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(`${API_BASE}/issues/export?${q}`, { method: 'GET', headers });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      return { success: false, message: (json as ApiResponse).message || res.statusText };
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition');
    const filename =
      disposition?.match(/filename="(.+)"/)?.[1] ?? `issues_${params.project ?? 'export'}.xlsx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    return { success: true };
  },
  getStageEstimates: (issueId: string, token: string) =>
    api.get<StageEstimate[]>(`/issues/${issueId}/stage-estimates`, token),
  getEstimateSummary: (issueId: string, token: string) =>
    api.get<EstimateSummary>(`/issues/${issueId}/estimate-summary`, token),
  submitStageEstimates: (
    issueId: string,
    estimates: Array<{ laneId: string; minutes: number; statusId?: string; assigneeId?: string }>,
    token: string
  ) => api.put<StageEstimate[]>(`/issues/${issueId}/stage-estimates`, { estimates }, token),
  approveStageEstimate: (issueId: string, estimateId: string, token: string, body?: { note?: string; force?: boolean }) =>
    api.post<StageEstimate>(`/issues/${issueId}/stage-estimates/${estimateId}/approve`, body ?? {}, token),
  rejectStageEstimate: (issueId: string, estimateId: string, rejectNote: string, token: string) =>
    api.post<StageEstimate>(`/issues/${issueId}/stage-estimates/${estimateId}/reject`, { rejectNote }, token),
};

export type IssueLinkType = 'blocks' | 'is_blocked_by' | 'duplicates' | 'is_duplicated_by' | 'relates_to' | 'clones' | 'is_cloned_by';

/** What to copy when cloning an issue (AUT-125). */
export interface CloneIssueOptions {
  title?: string;
  subtasks?: boolean;
  checklist?: boolean;
  labels?: boolean;
  links?: boolean;
  attachments?: boolean;
  watchers?: boolean;
}

/** What moving an issue to another project would map (AUT-125). */
export interface MoveIssuePreview {
  issue: { _id: string; key?: string; title: string };
  issueCount: number;
  target: { _id: string; key: string; name: string; statuses: string[]; types: string[]; priorities: string[]; customFields: Array<{ id: string; label: string; fieldType?: string }> };
  statuses: Array<{ from: string; to: string | null }>;
  types: Array<{ from: string; to: string | null }>;
  priorities: Array<{ from: string; to: string | null }>;
  customFields: Array<{ id: string; label: string; fieldType?: string; to: string | null }>;
}

export interface MoveIssueBody {
  project: string;
  statusMap?: Record<string, string>;
  typeMap?: Record<string, string>;
  priorityMap?: Record<string, string>;
  customFieldMap?: Record<string, string>;
}

/** API may add `is_subtask_of` for the virtual parent link (from Issue.parent), not user-created link types. */
export type IssueLinkTypeWithVirtual = IssueLinkType | 'is_subtask_of';

export interface IssueLink {
  _id: string;
  /** As stored, from the link's source. */
  linkType: IssueLinkTypeWithVirtual;
  direction: 'outbound' | 'inbound';
  /** What the link means from this issue (AUT-290); older servers leave it out. */
  relation?: IssueLinkTypeWithVirtual;
  /** Working days of lag (negative = lead) on a blocks link (AUT-130). */
  lagDays?: number;
  issue: { _id: string; key: string; title: string; project?: { _id: string; name: string; key: string } };
}

export interface IssueHistoryItem {
  _id: string;
  action: 'created' | 'field_change' | 'comment_added' | 'comment_updated';
  author: { _id: string; name: string };
  createdAt: string;
  field?: string;
  fromValue?: string;
  toValue?: string;
  commentId?: string;
  commentBody?: string;
  source?: 'taskflow' | 'ado';
  adoRev?: number;
}

export interface AdoWorkItemHistoryItem {
  _id: string;
  source: 'azure_devops';
  rev: number;
  action: 'created' | 'field_change';
  author: { name: string; email?: string };
  createdAt: string;
  field?: string;
  fromValue?: string;
  toValue?: string;
  adoWorkItemId: number;
}

export interface IssueAdoHistoryResponse {
  items: AdoWorkItemHistoryItem[];
  adoWorkItemId?: number;
  adoUrl?: string;
}

/* Comments */
export interface Comment {
  _id: string;
  body: string;
  issue: string;
  author: { _id: string; name: string; email: string };
  createdAt: string;
  updatedAt?: string;
}

export const commentsApi = {
  list: (issueId: string, page = 1, limit = 20, token: string) =>
    api.get<Paginated<Comment>>(`/issues/${issueId}/comments?page=${page}&limit=${limit}`, token),
  create: (issueId: string, body: string, token: string) =>
    api.post<Comment>(`/issues/${issueId}/comments`, { body }, token),
  update: (issueId: string, commentId: string, body: string, token: string) =>
    api.patch<Comment>(`/issues/${issueId}/comments/${commentId}`, { body }, token),
  delete: (issueId: string, commentId: string, token: string) =>
    api.delete(`/issues/${issueId}/comments/${commentId}`, token),
};

/* Attachments */
export interface Attachment {
  _id: string;
  issue: string;
  url: string;
  originalName: string;
  mimeType: string;
  size: number;
  uploadedBy: { _id: string; name: string };
  createdAt: string;
  /** Set on a deleted attachment (AUT-289). */
  deletedAt?: string | null;
  /** Last moment a deleted attachment can be restored. */
  restoreUntil?: string;
}

export const attachmentsApi = {
  list: (issueId: string, token: string) =>
    api.get<Attachment[]>(`/issues/${issueId}/attachments`, token),
  add: (
    issueId: string,
    data: { url: string; originalName: string; mimeType: string; size: number },
    token: string
  ) => api.post<Attachment>(`/issues/${issueId}/attachments`, data, token),
  remove: (issueId: string, attachmentId: string, token: string) =>
    api.delete(`/issues/${issueId}/attachments/${attachmentId}`, token),
  /** Your deleted attachments on this issue that can still be restored (AUT-289). */
  listDeleted: (issueId: string, token: string) =>
    api.get<Attachment[]>(`/issues/${issueId}/attachments/deleted`, token),
  restore: (issueId: string, attachmentId: string, token: string) =>
    api.post<Attachment>(`/issues/${issueId}/attachments/${attachmentId}/restore`, {}, token),
};

/* Work logs / Timesheet */
export interface WorkLog {
  _id: string;
  issue: string;
  author: { _id: string; name: string; email: string };
  minutesSpent: number;
  date: string;
  description?: string;
  laneId?: string;
  overrunReason?: string;
  createdAt: string;
}

export interface TimesheetUserRow {
  userId: string;
  userName: string;
  byDate: Record<string, number>;
  total: number;
}

export interface TimesheetResult {
  byUser: TimesheetUserRow[];
  byDate: Record<string, number>;
  dateRange: { start: string; end: string };
  /** Whose time the page shows (AUT-375): only yours, your scope, or everyone. Project timesheets leave it out. */
  scope?: 'self' | 'team' | 'all';
}

/** One person or one team, for someone who can see more than their own time (AUT-375). */
export type TimesheetPick = { userId?: string; teamId?: string };
const pickQs = (pick?: TimesheetPick) => Object.fromEntries(Object.entries(pick ?? {}).filter(([, v]) => v)) as Record<string, string>;

export const workLogsApi = {
  list: (issueId: string, page = 1, limit = 20, token: string) =>
    api.get<Paginated<WorkLog>>(
      `/issues/${issueId}/work-logs?page=${page}&limit=${limit}`,
      token
    ),
  create: (
    issueId: string,
    body: { minutesSpent: number; date: string; description?: string; laneId?: string; overrunReason?: string; remaining?: RemainingAdjust },
    token: string
  ) => api.post<WorkLog>(`/issues/${issueId}/work-logs`, body, token),
  update: (
    issueId: string,
    workLogId: string,
    body: Partial<{ minutesSpent: number; date: string; description?: string; billable?: boolean }>,
    token: string
  ) => api.patch<WorkLog>(`/issues/${issueId}/work-logs/${workLogId}`, body, token),
  delete: (issueId: string, workLogId: string, token: string) =>
    api.delete(`/issues/${issueId}/work-logs/${workLogId}`, token),
};

export interface TimesheetDetailItem {
  _id: string;
  issueId: string;
  issueKey: string;
  issueTitle: string;
  projectName: string;
  projectId: string;
  minutesSpent: number;
  date: string;
  description?: string;
  billable?: boolean;
  approvalStatus?: string;
  authorId: string;
  authorName: string;
  createdAt: string;
}

/** Timesheet autopilot (AUT-109). */
export interface DraftIssue {
  id: string;
  key: string;
  title: string;
  projectId: string;
}
export type DraftLane = { id: string; left: number } | null;
export interface TimesheetDraftEntry {
  key: string;
  source: 'activity' | 'meeting' | 'planned';
  projectId: string | null;
  projectName: string | null;
  issue: DraftIssue | null;
  minutes: number;
  description: string;
  reasons: string[];
  ready: boolean;
  billable: boolean;
  lane: DraftLane;
}
export interface TimesheetDraftDay {
  date: string;
  state: 'work' | 'off' | 'future';
  offReason: string | null;
  target: number;
  logged: number;
  quiet: 'morning' | 'afternoon' | null;
  notes: string[];
  entries: TimesheetDraftEntry[];
}
export interface TimesheetWeekDraft {
  weekStart: string;
  today: string;
  status: 'submitted' | 'approved' | 'rejected' | null;
  githubName: string;
  usesGithub: boolean;
  days: TimesheetDraftDay[];
}
export interface AcceptEntry {
  key: string;
  date: string;
  issueId: string;
  minutes: number;
  description: string;
  billable: boolean;
  laneId?: string;
  overrunReason?: string;
}
export const timesheetDraftApi = {
  week: (week: string, token: string) => api.get<TimesheetWeekDraft>(`/timesheet/draft?week=${week}`, token),
  issues: (q: string, projectId: string | null, token: string) =>
    api.get<Array<DraftIssue & { projectName: string | null; lane: DraftLane }>>(`/timesheet/draft/issues?${new URLSearchParams({ q, ...(projectId ? { projectId } : {}) })}`, token),
  setGithubName: (githubName: string, token: string) => api.put<{ githubName: string }>('/timesheet/draft/github-name', { githubName }, token),
  accept: (weekStart: string, entries: AcceptEntry[], token: string) =>
    api.post<{ logged: number; failed: number; results: Array<{ key: string; ok: boolean; message?: string }> }>('/timesheet/draft/accept', { weekStart, entries }, token),
  submit: (weekStart: string, token: string) => api.post('/timesheet/approvals/submit', { weekStart }, token),
};

export const timesheetApi = {
  /** Global timesheet across all projects the user is a member of. */
  getGlobal: (startDate: string, endDate: string, token: string, pick?: TimesheetPick) => {
    const q = new URLSearchParams({ startDate, endDate, ...pickQs(pick) }).toString();
    return api.get<TimesheetResult>(`/timesheet?${q}`, token);
  },
  /** Project-specific timesheet for a single project. */
  getProject: (projectId: string, startDate: string, endDate: string, token: string) => {
    const q = new URLSearchParams({ startDate, endDate }).toString();
    return api.get<TimesheetResult>(`/projects/${projectId}/timesheet?${q}`, token);
  },
  /** Work logs for a specific user and date. */
  getDetails: (userId: string, date: string, token: string) => {
    const q = new URLSearchParams({ userId, date }).toString();
    return api.get<TimesheetDetailItem[]>(`/timesheet/details?${q}`, token);
  },
  /** Download detailed timesheet as Excel file. */
  downloadExcel: async (startDate: string, endDate: string, token: string, pick?: TimesheetPick): Promise<{ success: boolean; message?: string }> => {
    const q = new URLSearchParams({ startDate, endDate, ...pickQs(pick) }).toString();
    const headers: HeadersInit = {
      ...taskflowOrgHeaders(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetch(`${API_BASE}/timesheet/export?${q}`, { method: 'GET', headers });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      return { success: false, message: (json as ApiResponse).message || res.statusText };
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition');
    const filename = disposition?.match(/filename="(.+)"/)?.[1] ?? `timesheet_${startDate}_to_${endDate}.xlsx`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    return { success: true };
  },
};

/* Boards */
export interface BoardColumn {
  name: string;
  statusId: string;
  /** Additional statuses that should be displayed in this column (optional). */
  visibleStatuses?: string[];
  order: number;
  /** Work-in-progress limits (AUT-124). */
  wipMin?: number | null;
  wipMax?: number | null;
}

/** How a board groups its cards into rows (AUT-124). */
export type BoardSwimlane = 'none' | 'assignee' | 'parent' | 'priority';
export const BOARD_SWIMLANE_LABEL: Record<BoardSwimlane, string> = {
  none: 'No swimlanes',
  assignee: 'Assignee',
  parent: 'Epic / parent',
  priority: 'Priority',
};

/** A person's own view of a board. */
export interface BoardView {
  swimlane: BoardSwimlane;
  boardSwimlane: BoardSwimlane;
  mine: BoardSwimlane | null;
  collapsedLanes: string[];
}

/** Returned with an issue moved on a board past a column limit when the project only logs rule breaks. */
export interface WipWarning {
  board: string;
  column: string;
  limit: number;
  count: number;
}

export interface Board {
  _id: string;
  name: string;
  type: 'Kanban' | 'Scrum';
  project: { _id: string; name: string; key: string };
  columns: BoardColumn[];
  swimlane?: BoardSwimlane;
  /** Sprints linked to this board (Scrum boards), from the board list. */
  sprintCount?: number;
  /** The sprint currently running on this board, from the board list. */
  activeSprint?: { _id: string; name: string } | null;
}

export type BoardPatch = Partial<{
  name: string;
  type: 'Kanban' | 'Scrum';
  columns: BoardColumn[];
  swimlane: BoardSwimlane;
}>;

export const boardsApi = {
  list: (page = 1, limit = 20, projectId: string | undefined, token: string) => {
    const q = projectId ? `page=${page}&limit=${limit}&project=${projectId}` : `page=${page}&limit=${limit}`;
    return api.get<Paginated<Board>>(`/boards?${q}`, token);
  },
  get: (id: string, token: string) => api.get<Board>(`/boards/${id}`, token),
  create: (body: { name: string; type: 'Kanban' | 'Scrum'; project: string; columns?: BoardColumn[] }, token: string) =>
    api.post<Board>('/boards', body, token),
  update: (id: string, body: BoardPatch, token: string) =>
    api.patch<Board>(`/boards/${id}`, body, token),
  delete: (id: string, token: string) =>
    api.delete<{ message: string; movedSprints: number; movedTo: { _id: string; name: string } | null }>(`/boards/${id}`, token),
  getView: (id: string, token: string) => api.get<BoardView>(`/boards/${id}/view`, token),
  saveView: (id: string, body: { swimlane?: BoardSwimlane | null; collapsedLanes?: string[] }, token: string) =>
    api.put<BoardView>(`/boards/${id}/view`, body, token),
};

/* Sprints */
export interface Sprint {
  _id: string;
  name: string;
  project: { _id: string; name: string; key: string };
  board: { _id: string; name: string; type: string };
  startDate?: string;
  endDate?: string;
  status: 'planned' | 'active' | 'completed';
  /** What the team means to achieve in this sprint (AUT-123). */
  goal?: string;
  goalOutcome?: SprintGoalOutcome | null;
  goalNote?: string;
}

export type SprintGoalOutcome = 'met' | 'partly' | 'not_met';
export const SPRINT_GOAL_OUTCOME_LABEL: Record<SprintGoalOutcome, string> = {
  met: 'Goal met',
  partly: 'Goal partly met',
  not_met: 'Goal not met',
};

/** Capacity planning for a sprint (AUT-123). */
export interface SprintMemberCapacity {
  userId: string;
  name: string;
  email?: string;
  notMember?: boolean;
  weeklyCapacityHours: number;
  workingDays: number;
  leaveDays: number;
  pendingLeaveDays: number;
  holidayDays: number;
  sharePct: number;
  shareSource: 'project_booking' | 'other_bookings' | 'none';
  availableHours: number;
  availablePoints: number | null;
  committedIssues: number;
  committedPoints: number;
  committedHours: number;
  unestimatedIssues: number;
  overHours: boolean;
  overPoints: boolean;
  loadPct: number | null;
}

export interface SprintCapacity {
  sprint: { id: string; name: string; status: string; goal?: string; startDate: string; endDate: string; datesAssumed: boolean };
  hoursPerStoryPoint: number | null;
  members: SprintMemberCapacity[];
  unassigned: { issues: number; points: number; hours: number };
  totals: {
    availableHours: number;
    availablePoints: number | null;
    committedHours: number;
    committedPoints: number;
    overHours: boolean;
    overPoints: boolean;
    loadPct: number | null;
  };
  recentVelocity: number | null;
  warnings: string[];
}

export const sprintsApi = {
  list: (
    page = 1,
    limit = 20,
    projectId: string | undefined,
    boardId: string | undefined,
    token: string,
    status?: string
  ) => {
    const p = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (projectId) p.set('project', projectId);
    if (boardId) p.set('board', boardId);
    if (status) p.set('status', status);
    return api.get<Paginated<Sprint>>(`/sprints?${p}`, token);
  },
  get: (id: string, token: string) => api.get<Sprint>(`/sprints/${id}`, token),
  /** Without a board the project's Scrum board is used (and created if the project has none). */
  create: (body: { name: string; project: string; board?: string; startDate?: string; endDate?: string; goal?: string }, token: string) =>
    api.post<Sprint & { boardCreated?: boolean }>('/sprints', body, token),
  update: (
    id: string,
    body: { name?: string; board?: string; startDate?: string; endDate?: string; goal?: string; goalOutcome?: SprintGoalOutcome | null; goalNote?: string },
    token: string
  ) => api.patch<Sprint>(`/sprints/${id}`, body, token),
  start: (id: string, token: string, body: { goal?: string } = {}) => api.post<Sprint>(`/sprints/${id}/start`, body, token),
  complete: (id: string, token: string, body: { goalOutcome?: SprintGoalOutcome; goalNote?: string } = {}) =>
    api.post<Sprint>(`/sprints/${id}/complete`, body, token),
  capacity: (id: string, token: string) => api.get<SprintCapacity>(`/sprints/${id}/capacity`, token),
  delete: (id: string, token: string) => api.delete(`/sprints/${id}`, token),
  getReport: (projectId: string, sprintId: string, token: string) =>
    api.get<{
      burndown: { date: string; ideal: number; actual: number }[];
      /** Remaining hours and the hours burndown (AUT-127). */
      hours?: SprintHoursReport;
      velocity: { sprintName: string; completedSP: number }[];
      summary: {
        totalIssues: number;
        completedIssues: number;
        remainingIssues: number;
        storyPointsCommitted: number;
        storyPointsCompleted: number;
        storyPointsRemaining: number;
      };
    }>(`/projects/${projectId}/sprints/${sprintId}/report`, token),
  getCompletionPreview: (sprintId: string, projectId: string, token: string) =>
    api.get<{ incompleteCount: number; incompleteIssues: { _id: string; key?: string; title: string }[] }>(
      `/sprints/${sprintId}/completion-preview?project=${projectId}`,
      token
    ),
};

// ── Customer Portal Types ─────────────────────────────────────────────────
export interface PortalComment {
  _id?: string;
  body: string;
  authorName: string;
  customerId: string;
  forwardedToIssue: boolean;
  createdAt: string;
}

export interface IssuePortalComment {
  _id: string;
  body: string;
  author?: { _id: string; name: string; email: string };
  portalVisible?: boolean;
  portalHighlighted?: boolean;
  portalAuthorName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TicketHistoryItem {
  _id: string;
  action: 'created' | 'field_change' | 'comment_added' | 'comment_updated';
  author: { _id: string; name: string };
  createdAt: string;
  field?: string;
  fromValue?: string;
  toValue?: string;
  commentId?: string;
  commentBody?: string;
}

export interface WorkLogByUser {
  _id: string;
  authorName?: string;
  authorEmail?: string;
  totalMinutes: number;
}

export interface ChildTask {
  _id: string;
  key?: string;
  title: string;
  status: string;
  priority: string;
  type: string;
  assignee?: { _id: string; name: string; email: string };
}

export interface IssueLinkItem {
  _id: string;
  linkType: string;
  sourceIssue: { _id: string; key?: string; title: string; status: string; type: string; priority: string };
  targetIssue: { _id: string; key?: string; title: string; status: string; type: string; priority: string };
}

export interface LinkedIssueDetails {
  _id: string;
  key?: string;
  title: string;
  status: string;
  priority: string;
  assignee?: { _id: string; name: string; email: string; avatarUrl?: string };
  timeEstimateMinutes?: number;
}

export interface TicketDetails {
  totalLoggedMinutes: number;
  workLogByUser: WorkLogByUser[];
  issueHistory: TicketHistoryItem[];
  assigneeHistory: TicketHistoryItem[];
  childTasks: ChildTask[];
  issueLinks: IssueLinkItem[];
  portalVisibleComments: IssuePortalComment[];
}

export interface LinkedServiceTicket {
  _id: string;
  subject: string;
  status: string;
  priority: string;
  workClassification?: 'billable_change' | 'fix';
  comments?: Array<{ body: string; authorName?: string; createdAt: string }>;
}

export interface CustomerRequest {
  _id: string;
  customerOrgId: { _id: string; name: string; slug: string } | string;
  projectId: { _id: string; name: string; key: string } | string;
  title: string;
  description: string;
  type: 'bug' | 'feature' | 'suggestion' | 'concern' | 'other';
  priority: 'low' | 'medium' | 'high' | 'critical';
  attachments: string[];
  createdBy: { _id: string; name: string; email: string } | string;
  approvalFlow: {
    customerAdminStage: { required: boolean; status: string; reviewedBy?: { name: string }; reviewedAt?: string; note?: string };
    taskflowStage: { status: string; reviewedBy?: { name: string }; reviewedAt?: string; note?: string };
  };
  status: string;
  linkedIssueId?: string;
  linkedIssueKey?: string;
  linkedServiceTicketId?: string;
  workClassification?: 'billable_change' | 'fix';
  linkedIssue?: LinkedIssueDetails;
  linkedTicket?: LinkedServiceTicket;
  ticketDetails?: TicketDetails;
  portalComments?: PortalComment[];
  closureEmailSentAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerMember {
  _id: string;
  name: string;
  email: string;
  avatarUrl?: string;
  roleId: { _id: string; name: string; permissions: string[] } | string;
  isOrgAdmin: boolean;
  status: string;
  mustChangePassword: boolean;
  createdAt: string;
  permissionOverrides?: { granted: string[]; revoked: string[] };
}

export interface CustomerRole {
  _id: string;
  name: string;
  permissions: string[];
  isDefault: boolean;
  isSystemRole: boolean;
}

export interface ProjectMapping {
  _id: string;
  projectId: { _id: string; name: string; key: string };
  allowedRequestTypes: string[];
  /** AUT-246: the types customers may raise here, with the workspace's own names (every type that is on when none chosen). */
  requestTypes?: Array<{ key: string; label: string }>;
  status: string;
}

export interface CustomerOrg {
  _id: string;
  name: string;
  slug: string;
  taskflowOrganizationId?: string;
  contactEmail: string;
  contactPhone?: string;
  description?: string;
  status: string;
  createdAt: string;
  crmAccountId?: string;
  memberCount?: number;
  linkedLead?: { _id: string; title: string; status: string };
  linkedDeals?: Array<{ _id: string; title: string; status: string; value?: number; currency?: string }>;
  linkedAccount?: { _id: string; name: string; type?: string };
}

export interface CommercialHandoffResult {
  customerOrgId?: string;
  projectId?: string;
  skipped?: string[];
  warnings?: string[];
}

export interface CreateRequestInput {
  projectId: string;
  title: string;
  description: string;
  type: string;
  priority: string;
  attachments?: string[];
  /** The AI answer shown while the request was written (AUT-112). */
  answerId?: string;
}

export interface InviteMemberInput {
  name: string;
  email: string;
  roleId: string;
}

export interface CreateOrgInput {
  name: string;
  contactEmail: string;
  adminName: string;
  adminEmail: string;
  contactPhone?: string;
  description?: string;
  leadId?: string;
  dealId?: string;
}

// ── CRM API ────────────────────────────────────────────────────────────────
export interface CrmAccount {
  _id: string;
  name: string;
  type: string;
  industry?: string;
  website?: string;
  size?: string;
  tags?: string[];
  ownerId?: string;
  customerOrgId?: string;
  billingAddress?: string | null;
  /** The address's parts, from PIN/ZIP suggestions (AUT-363). */
  billingPostalCode?: string | null;
  billingCity?: string | null;
  billingState?: string | null;
  billingCountry?: string | null;
  /** The customer's tax ID, checked against the country's format (AUT-366). */
  taxId?: string | null;
  notes?: string;
  healthScore?: number;
  /** Currency the customer is invoiced in; empty = the workspace base currency (AUT-151). */
  billingCurrency?: string | null;
  /** Where invoices and payment reminders go; empty = the portal contact (AUT-154). */
  billingEmail?: string | null;
  /** Copies of payment reminders (AUT-312): a list, or one text with commas when saving. */
  billingCc?: string[] | string | null;
  /** Payment reminders are paused for every invoice of this account (AUT-154). */
  paymentRemindersPaused?: { at: string; reason: string; by?: string } | null;
  /** How dates and numbers are written on this customer's quotations; empty = the workspace's (AUT-251). */
  documentDateFormat?: string | null;
  documentNumberFormat?: string | null;
}

export interface CrmContact {
  _id: string;
  accountId?: string;
  customerOrgId?: string | { _id: string; name?: string };
  /** Linked portal account; null = staff said none; not set = matched by email (AUT-101). */
  customerUserId?: string | null;
  name: string;
  email?: string;
  phone?: string;
  title?: string;
  department?: string;
  isPrimary?: boolean;
  origin?: 'crm' | 'lead' | 'portal' | 'hrms' | 'staff';
}

export type CrmTerritoryMatch = { countries: string[]; regions: string[]; industries: string[]; companySizes: string[] };

export interface CrmTerritoryInput {
  name: string;
  description?: string;
  color?: string;
  active: boolean;
  match: CrmTerritoryMatch;
  ownerIds: string[];
  teamIds: string[];
}

export interface CrmTerritory extends Omit<CrmTerritoryInput, 'ownerIds' | 'teamIds'> {
  _id: string;
  order: number;
  ownerIds: Array<{ _id: string; name?: string; email?: string }>;
  teamIds: Array<{ _id: string; name?: string }>;
  leadCount: number;
  dealCount: number;
}

/** A record's territory as lists and detail screens return it (populated). */
export type CrmTerritoryRef = string | { _id: string; name?: string; color?: string } | null;

export type SalesTargetMetric = 'won_value' | 'won_count' | 'new_leads';

export interface SalesTarget {
  _id: string;
  subjectType: 'person' | 'team';
  person: { _id: string; name?: string; email?: string } | null;
  team: { _id: string; name: string; memberCount: number } | null;
  metric: SalesTargetMetric;
  amount: number;
  currency?: string;
  notes?: string;
  actual: number;
  percent: number | null;
  expectedPercent: number | null;
  status: 'met' | 'on_track' | 'behind' | 'missed' | 'no_target';
  unconvertedDeals: number;
  canManage: boolean;
}

export interface SalesTargetList {
  period: string;
  periodType: 'month' | 'quarter';
  start: string;
  end: string;
  targets: SalesTarget[];
  settableTeams?: Array<{ _id: string; name: string }>;
}

export interface CrmAssignmentRule {
  _id?: string;
  name: string;
  enabled: boolean;
  match: { sources: string[]; serviceInterests: string[]; countries: string[]; industries: string[]; companySizes: string[]; territories?: string[] };
  teamId: string;
  teamName?: string | null;
  method: 'round_robin' | 'least_open';
  availablePeople?: number;
}

export interface CrmAssignmentSettings {
  rules: CrmAssignmentRule[];
  teams: Array<{ _id: string; name: string; availablePeople: number }>;
  updatedAt: string | null;
}

export interface CrmLead {
  _id: string;
  title: string;
  source: string;
  status: string;
  score?: number;
  assigneeId?: string | { _id: string; name?: string; email?: string };
  contactName?: string;
  contactEmail?: string;
  /** At a throwaway domain (AUT-273). */
  throwawayEmail?: boolean;
  contactPhone?: string;
  jobTitle?: string;
  companyName?: string;
  website?: string;
  industry?: string;
  companySize?: string;
  country?: string;
  /** Two-letter code beside the country text (AUT-258). */
  countryCode?: string;
  serviceInterest?: string[];
  techStack?: string;
  estimatedBudget?: number;
  currency?: string;
  timeline?: string;
  decisionRole?: string;
  campaign?: string;
  campaignId?: string | { _id: string; name?: string; code?: string; status?: string; utmCampaign?: string };
  tags?: string[];
  competitor?: string;
  ndaRequired?: boolean;
  rfpReceived?: boolean;
  nextFollowUpAt?: string;
  disqualifyReason?: string;
  notes?: string;
  additionalContacts?: Array<{
    name?: string;
    email?: string;
    phone?: string;
    jobTitle?: string;
    decisionRole?: string;
    contactId?: string;
  }>;
  region?: string;
  /** ISO 3166-2 code beside the region text, e.g. IN-KL (AUT-259). */
  regionCode?: string;
  territoryId?: CrmTerritoryRef;
  territoryManual?: boolean;
  /** Automatic assignments by the lead assignment rules (AUT-46). */
  assignmentLog?: Array<{ at: string; assigneeId: string | { _id: string; name?: string }; ruleName?: string; method?: string; byId?: string }>;
  dealId?: string | { _id: string; title?: string; status?: string; value?: number; currency?: string };
  accountId?: string | { _id: string; name?: string; type?: string };
  customerOrgId?: string | { _id: string; name?: string; status?: string; contactEmail?: string };
  createdAt?: string;
  updatedAt?: string;
}

export type LeadDuplicateReason = 'email' | 'phone' | 'company' | 'domain' | 'contact';

export interface LeadDuplicate {
  _id: string;
  title: string;
  status: string;
  companyName?: string;
  contactName?: string;
  contactEmail?: string;
  contactPhone?: string;
  updatedAt?: string;
  reasons: LeadDuplicateReason[];
  assigneeId?: string;
  assigneeName?: string;
  /** Outside your CRM reach: only that it exists, why it matched and who has it are shown. */
  outOfScope?: boolean;
}

export interface CustomerOrgMatch {
  _id: string;
  name: string;
  status?: string;
  contactEmail?: string;
  contactPhone?: string;
  reasons: LeadDuplicateReason[];
}

/** How leads and deals may move between stages (AUT-32). */
export interface CrmStageRules {
  leads: { allowSkip: boolean; allowBack: boolean };
  deals: { allowSkip: boolean; allowBack: boolean };
  updatedAt: string | null;
}

export type QuoteHandoffStep = 'account' | 'contract' | 'invoice' | 'delivery' | 'deal';
/** What happened after a quotation was accepted (AUT-33): each step to billing and delivery. */
export interface CrmQuoteHandoff {
  status: 'done' | 'failed';
  steps: Array<{ key: QuoteHandoffStep; status: 'done' | 'failed' | 'skipped'; at: string; refId?: string; error?: string }>;
  failedStep?: QuoteHandoffStep;
  error?: string;
  attempts: number;
  lastAttemptAt: string;
}

/** How a quotation was accepted or rejected: by staff, or by the customer online. */
export interface CrmQuoteResponse {
  decision: 'accepted' | 'rejected';
  via: 'staff' | 'link' | 'portal';
  name?: string;
  email?: string;
  note?: string;
  at: string;
}

/** A quotation as the customer sees it (secure link or portal). */
export interface CustomerQuoteView {
  _id: string;
  title: string;
  status: 'sent' | 'accepted' | 'rejected' | 'expired';
  company: string;
  customer: string;
  issueDate?: string;
  validUntil?: string;
  currency: string;
  lineItems: Array<{ description: string; section?: string; billingType?: string; quantity?: number; unit?: string | null; quantityText?: string | null; unitPrice?: number; discountPercent?: number; taxRate?: number; amount?: number }>;
  /** Sections with subtotals; optional ones are not in the total (AUT-380). */
  sections?: Array<{ name: string; subtotal: number; optional: boolean }>;
  subtotal: number;
  discountAmount?: number;
  taxTotal?: number;
  total: number;
  notes?: string;
  canRespond: boolean;
  response: Pick<CrmQuoteResponse, 'decision' | 'via' | 'name' | 'at' | 'note'> | null;
}

export const publicQuoteApi = {
  get: (token: string) => api.get<CustomerQuoteView>(`/public/quotes/${encodeURIComponent(token)}`),
  respond: (token: string, body: { decision: 'accept' | 'reject'; name: string; email?: string; note?: string }) =>
    api.post<CustomerQuoteView>(`/public/quotes/${encodeURIComponent(token)}/respond`, body),
};

export const customerQuotesApi = {
  list: (token: string) => api.get<CustomerQuoteView[]>('/customer/quotes', token),
  downloadPdf: (id: string, token: string) => downloadProtectedFile(`/customer/quotes/${id}/pdf?download=1`, token, `quotation-${id.slice(-8)}.pdf`),
  respond: (id: string, body: { decision: 'accept' | 'reject'; note?: string }, token: string) =>
    api.post<CustomerQuoteView>(`/customer/quotes/${id}/respond`, body, token),
};

/** An invoice in the customer portal list (AUT-153). */
export interface PortalInvoiceRow {
  _id: string;
  number: string;
  status: 'sent' | 'overdue' | 'paid';
  issueDate: string;
  dueDate: string | null;
  currency: string;
  subtotal: number;
  taxTotal: number;
  total: number;
  amountPaid: number;
  amountCredited: number;
  balance: number;
  project: { name?: string; key?: string } | null;
  contract: { title?: string } | null;
  payUrl: string | null;
  canPayOnline: boolean;
}

/** An invoice opened in the customer portal; shaped like a billing invoice so the same PDF can be made. */
export interface PortalInvoice extends Omit<PortalInvoiceRow, 'project' | 'contract'> {
  paymentTerms?: string;
  poNumber?: string;
  servicePeriodStart?: string;
  servicePeriodEnd?: string;
  accountId?: { name?: string } | string;
  customerOrgId?: { name?: string } | string;
  projectId?: { name?: string; key?: string } | string;
  contractId?: { title?: string } | string;
  /** quantityText is the quantity with its unit, as the workspace names it (AUT-365). */
  lines: Array<BillingInvoice['lines'][number] & { quantityText?: string | null }>;
  taxBreakdown?: BillingInvoice['taxBreakdown'];
  taxCode?: string;
  notes?: string;
  payments: Array<{ date: string; amount: number }>;
  creditNotes: Array<{ number: string; date: string; amount: number; reason?: string }>;
  seller: { name?: string; address?: string; taxId?: string } | null;
}

export interface PortalStatement {
  from: string;
  to: string;
  statements: Array<{
    currency: string;
    openingBalance: number;
    invoiced: number;
    paidAndCredited: number;
    balanceDue: number;
    entries: Array<{ date: string; type: 'invoice' | 'payment' | 'credit_note'; reference: string; description: string; debit: number; credit: number; balance: number; invoiceId?: string }>;
  }>;
}

export const customerInvoicesApi = {
  list: (token: string) =>
    api.get<{ invoices: PortalInvoiceRow[]; owed: Array<{ currency: string; balance: number; overdue: number }>; onlinePayments: boolean }>('/customer/invoices', token),
  get: (id: string, token: string) => api.get<PortalInvoice>(`/customer/invoices/${id}`, token),
  pay: (id: string, token: string) => api.post<{ url: string; amount: number; currency: string }>(`/customer/invoices/${id}/pay`, {}, token),
  /** The same PDF as in the app, made on the server (AUT-155). */
  downloadPdf: (id: string, number: string, token: string) => downloadProtectedFile(`/customer/invoices/${id}/pdf`, token, `invoice-${number}.pdf`),
  statement: (token: string, range?: { from?: string; to?: string }) => {
    const p = new URLSearchParams();
    if (range?.from) p.set('from', range.from);
    if (range?.to) p.set('to', range.to);
    const q = p.toString();
    return api.get<PortalStatement>(`/customer/invoices/statement${q ? `?${q}` : ''}`, token);
  },
};

/** Quotation discount limits (AUT-31). `myLimit` null = not limited. */
export interface CrmDiscountPolicy {
  enabled: boolean;
  defaultMaxPercent: number;
  roleLimits: Array<{ roleId: string; maxPercent: number }>;
  levelLimits: Array<{ level: string; maxPercent: number }>;
  updatedAt: string | null;
  myLimit?: number | null;
  /** Only for people who manage CRM settings. */
  options?: { roles: Array<{ _id: string; name: string }>; levels: string[] };
}

/** Discount in percent of list price, before tax: line discounts and the quote discount together. */
export function quoteDiscountPercent(q: { lineItems?: Array<{ quantity?: number; unitPrice?: number }>; subtotal?: number; discountAmount?: number }): number {
  const gross = (q.lineItems ?? []).reduce((s, l) => s + (Number(l.quantity ?? 1) || 0) * (Number(l.unitPrice ?? 0) || 0), 0);
  if (gross <= 0) return 0;
  const net = (Number(q.subtotal) || 0) - (Number(q.discountAmount) || 0);
  return Math.max(0, Math.round(((gross - net) / gross) * 10000) / 100);
}

export interface CrmEmailDomains {
  free: string[];
  disposable: string[];
  allowed: string[];
  shipped: { version: string; free: number; disposable: number };
}
export interface LeadDuplicateResult {
  leads: LeadDuplicate[];
  customerOrgs: CustomerOrgMatch[];
  /** The contact email is at a throwaway domain (AUT-273); the lead can still be saved. */
  throwawayEmail?: boolean;
}

export interface CrmLeadList {
  data: CrmLead[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface CrmLeadStats {
  statusCounts: Record<string, number>;
  open: number;
  overdueFollowUps: number;
  convertedThisMonth: number;
  conversionRate: number;
  total: number;
}

export interface CrmDeal {
  _id: string;
  title: string;
  accountId?: string | { _id: string; name: string; type?: string };
  customerOrgId?: string | { _id: string; name?: string };
  contactId?: string | { _id: string; name?: string; email?: string };
  stageId: string;
  pipelineId: string;
  value: number;
  currency: string;
  probability: number;
  status: string;
  expectedCloseDate?: string;
  projectId?: string | { _id: string; name?: string; key?: string };
  ownerId?: string | { _id: string; name?: string; email?: string };
  territoryId?: CrmTerritoryRef;
  territoryManual?: boolean;
  leadId?: string | { _id: string; title?: string };
  winReason?: string;
  lossReason?: string;
  competitorNotes?: string;
  lineItems?: Array<{ description: string; quantity: number; unitPrice: number; billingType?: 'fixed' | 'hourly' | 'milestone' }>;
  createdAt?: string;
  updatedAt?: string;
}

/** GET /crm/deals/:id — a deal with its pipeline and linked commercial records. */
export interface CrmDealDetail {
  deal: CrmDeal;
  pipeline: CrmPipeline | null;
  quotes: Array<{ _id: string; title: string; status: string; total: number; currency: string; version?: number; validUntil?: string; createdAt: string }>;
  contracts: Array<{ _id: string; title: string; status: string; value: number; currency: string; startDate?: string; endDate?: string; kind?: string }>;
}

export interface CrmPipeline {
  _id: string;
  name: string;
  isDefault: boolean;
  stages: Array<{ _id: string; name: string; order: number; probability: number; isWon?: boolean; isLost?: boolean }>;
  updatedAt?: string;
}

export type CrmQuoteBillingType = 'fixed' | 'hourly' | 'milestone';

export interface CrmQuoteLine {
  description: string;
  category?: string;
  quantity: number;
  unitPrice: number;
  billingType?: CrmQuoteBillingType;
  taxRate?: number;
  discountPercent?: number;
  amount?: number;
  /** Unit of the quantity (AUT-269), e.g. hour or licence. */
  unit?: string;
  /** Skill or role the work needs (AUT-107); not shown to the customer. */
  skill?: string;
  /** Hours of work, when they differ from the hours billed; not shown to the customer. */
  hours?: number | null;
}

export type MarginBand = 'loss' | 'low' | 'near' | 'good' | 'unknown';

/** What the quote simulator is asked (AUT-107). */
export interface QuoteSimInput {
  quoteId?: string;
  currency: string;
  discountPercent?: number;
  issueDate?: string;
  lineItems: CrmQuoteLine[];
  team?: Array<{ line: number; userIds: string[] }>;
  delayWeeks?: number;
  contractors?: number;
  extraDiscountPercent?: number;
}

/** Costs and exact margins are present only for people who may see hourly cost. */
export interface QuoteSimulation {
  currency: string;
  earliestStart: string | null;
  horizonEnd: string;
  start: string | null;
  end: string | null;
  canSeeCost: boolean;
  targetMarginPercent: number;
  minimumMarginPercent: number;
  approveBelowMinimum: boolean;
  skills: string[];
  contractorCostKnown: boolean;
  contractorHours: number;
  lines: Array<{
    index: number;
    description: string;
    skill: string;
    hours: number;
    price: number;
    issue: 'no_hours' | 'no_skill' | 'nobody' | 'too_long' | null;
    start: string | null;
    end: string | null;
    band: MarginBand;
    contractorHours: number;
    team: Array<{ userId: string; name: string; hours: number; hourlyCost?: number | null }>;
    candidates: Array<{ userId: string; name: string; freeHours: number; finish: string | null }>;
    cost?: number | null;
    marginPercent?: number | null;
  }>;
  totals: { price: number; hours: number; band: MarginBand; uncostedLines: number; cost?: number | null; margin?: number | null; marginPercent?: number | null };
  /** Why the panel says what it says (AUT-377). */
  people?: Array<{ userId: string; name: string; skills: string[] }>;
  nobodyHasSkills?: boolean;
  busy?: Array<{ userId: string; name: string; bookedPercent: number; bookings: Array<{ label: string; percent: number; soft: boolean; start: string; end: string | null; projectId: string | null }> }>;
  marginMissing?: Array<{ code: 'no_price' | 'not_planned' | 'no_hourly_cost' | 'contractor_cost' | 'too_few_costs'; count?: number; names?: string[] }>;
}

export interface QuoteReservation {
  _id: string;
  userId: string;
  name: string;
  percent: number;
  startDate: string;
  endDate: string | null;
  firm: boolean;
  expiresAt: string | null;
}

export interface QuoteSimulatorSettings {
  targetMarginPercent: number;
  minimumMarginPercent: number;
  approveBelowMinimum: boolean;
  contractorHourlyCost?: number | null;
  contractorCurrency: string;
  reservationDays: number;
}

export interface CrmQuoteHistoryEntry {
  at: string;
  action: 'created' | 'updated' | 'sent' | 'status_changed' | 'emailed';
  message: string;
  userId?: string | { _id: string; name?: string; email?: string };
  meta?: Record<string, unknown>;
}

export interface CrmQuote {
  _id: string;
  title: string;
  dealId?: string | { _id: string; title?: string; status?: string; value?: number; currency?: string };
  leadId?:
    | string
    | {
        _id: string;
        title?: string;
        companyName?: string;
        status?: string;
        contactName?: string;
        contactEmail?: string;
        additionalContacts?: Array<{ name?: string; email?: string; jobTitle?: string }>;
      };
  accountId?: string | { _id: string; name?: string; type?: string; industry?: string; website?: string };
  customerOrgId?: string | { _id: string; name?: string; contactEmail?: string };
  contactId?: string | { _id: string; name?: string; email?: string };
  status: string;
  version?: number;
  subtotal: number;
  discountPercent?: number;
  discountAmount?: number;
  taxTotal?: number;
  total?: number;
  currency: string;
  taxCode?: string;
  lineItems?: CrmQuoteLine[];
  notes?: string;
  issueDate?: string;
  validUntil?: string;
  projectId?: string;
  handoff?: CrmQuoteHandoff;
  response?: CrmQuoteResponse;
  history?: CrmQuoteHistoryEntry[];
  createdBy?: string | { _id: string; name?: string; email?: string };
  createdAt?: string;
  updatedAt?: string;
}

export interface CrmActivity {
  _id: string;
  type: string;
  subject: string;
  body?: string;
  dueAt?: string;
  completedAt?: string;
  relatedType?: string;
  relatedId?: string;
  relatedTitle?: string;
  assigneeId?: string | { _id: string; name?: string; email?: string };
  /** A customer who asked for this in the portal (AUT-303). */
  requestedByCustomer?: { customerUserId: string; name?: string; email?: string } | null;
  createdAt?: string;
}

export interface CrmCampaign {
  _id: string;
  name: string;
  code: string;
  type: string;
  status: string;
  channel?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  startsAt?: string;
  endsAt?: string;
  budget?: number;
  currency?: string;
  notes?: string;
  leadCount?: number;
  convertedCount?: number;
  openCount?: number;
}

export type CrmContractSupportPeriod = 'lifelong_with_payment' | 'from_prod_release' | 'from_last_invoice';

export interface CrmContract {
  _id: string;
  title: string;
  accountId?: string | { _id: string; name: string; type?: string };
  customerOrgId?: string | { _id: string; name?: string };
  kind?: 'msa' | 'retainer' | 'amc' | 'hourly' | 'other';
  value: number;
  currency: string;
  status: string;
  billingCycle?: string;
  startDate?: string;
  endDate?: string;
  renewalDate?: string;
  autoRenew?: boolean;
  hoursIncluded?: number;
  /** Worked out from time logged in the current billing period (AUT-134). */
  hoursUsed?: number;
  hoursPeriod?: { start: string; end: string | null };
  /** Hours used before tracking started, counted in the first billing period. */
  openingHoursUsed?: number;
  billableOnly?: boolean;
  hourlyRate?: number;
  supportPeriod?: CrmContractSupportPeriod;
  supportDurationMonths?: number;
  prodReleaseDate?: string;
  lastInvoiceDate?: string | null;
  supportEndsAt?: string | null;
  supportNote?: string;
  recentInvoices?: Array<{
    _id: string;
    number: string;
    status: string;
    issueDate: string;
    total: number;
    currency: string;
    amountPaid?: number;
  }>;
  notes?: string;
  cancelReason?: string;
  cancelledAt?: string;
  statusHistory?: Array<{ at: string; from: string; to: string; by?: string; reason?: string }>;
  /** Automatic renewals and expiry (AUT-131), and renewals won or lost through a renewal deal (AUT-139). */
  renewalHistory?: ContractRenewalEntry[];
  /** Whether the approval chain applies to the current terms, and where they stand (AUT-302). */
  approvalGate?: { needed: boolean; steps: string[]; state: 'none' | 'pending' | 'approved' | 'rejected' } | null;
  /** A renewal won through its deal that waits for the approval chain (AUT-302). */
  pendingRenewal?: { dealId: string; value: number; currency: string; endDate?: string; at: string } | null;
  /** Set when the renewal was lost: the day support ends and the offboarding checklist (AUT-299). */
  offboarding?: { supportEndsOn: string; dealId?: string; startedAt: string; ticketsFlagged?: number } | null;
  /** Agreement terms the AI review can fill (AUT-304). */
  paymentTermsDays?: number | null;
  liabilityCap?: string | null;
  governingLaw?: string | null;
  /** Renewal terms (AUT-139). */
  noticePeriodDays?: number | null;
  renewalTermMonths?: number | null;
  upliftPercent?: number | null;
  renewalOwnerId?: string | null;
  noticeDeadline?: string | null;
  renewalDealId?: string | null;
  keyDates?: ContractKeyDates;
  renewalDeal?: ContractRenewalDeal | null;
  /** Payment schedule with billed, paid and remaining (AUT-140). */
  billing?: ContractBilling;
  projectId?: string;
  slaPolicyId?: string | { _id: string; name: string };
  /** Agreement versions, newest last, plus the generated signature certificate (AUT-137). */
  documents?: ContractDocument[];
  currentDocumentId?: string;
  signatories?: ContractSignatory[];
  signing?: ContractSigning;
  /** Renewal-only viewers get a cut-down contract. */
  limited?: boolean;
  /** The MSA this statement of work sits under, and what it inherits from it (AUT-138). */
  parentContractId?: string | null;
  parent?: { _id: string; title: string; status: string };
  inheritedTerms?: {
    slaPolicy: { value: string | { _id: string; name: string }; from: 'own' | 'msa' } | null;
    hourlyRate: { value: number; currency?: string; from: 'own' | 'msa' } | null;
  };
  /** On an MSA: its statements of work and their committed value per currency. */
  sows?: Array<{ _id: string; title: string; kind?: string; status: string; value: number; currency: string; startDate?: string; endDate?: string }>;
  committedByCurrency?: Array<{ currency: string; value: number }>;
  amendments?: ContractAmendment[];
  original?: ContractTerms & { recordedAt: string };
  valueHistory?: Array<{
    at: string;
    by?: string;
    source: 'edit' | 'amendment' | 'renewal';
    amendmentNumber?: number;
    changes: Array<{ field: 'value' | 'endDate' | 'hoursIncluded' | 'hourlyRate'; from: unknown; to: unknown }>;
  }>;
}

/**
 * A won or lost renewal deal that already renewed (or let lapse) its contract is reopened only with that undone
 * (AUT-298): the server refuses with this code, and the screen asks before retrying with undoRenewal.
 */
export function renewalUndoPrompt(res: ApiResponse<unknown>): string | null {
  const data = res.data as { code?: string } | undefined;
  return !res.success && res.status === 409 && data?.code === 'renewal_applied' ? res.message || 'Reopening this deal undoes its renewal.' : null;
}

export interface ContractRenewalEntry {
  at: string;
  action: 'auto_renewed' | 'expired' | 'renewed' | 'renewal_lost' | 'renewal_undone';
  previousEndDate?: string;
  newEndDate?: string;
  terms?: number;
  previousValue?: number;
  newValue?: number;
  currency?: string;
  dealId?: string;
  /** Who won or lost the renewal deal (AUT-298); the contract page sends the name. */
  approvedBy?: string | { _id: string; name?: string; email?: string } | null;
  reason?: string;
  by?: 'system' | 'user';
  undoneAt?: string;
}

/** Notice deadline, renewal date and end date (AUT-139). The notice deadline is set only with a notice period. */
export interface ContractKeyDates {
  noticeDeadline: string | null;
  renewalDate: string | null;
  endDate: string | null;
  daysToNotice: number | null;
  daysToRenewal: number | null;
}

export interface ContractRenewalDeal {
  _id: string;
  title: string;
  status: 'open' | 'won' | 'lost';
  value: number;
  currency: string;
  expectedCloseDate?: string;
  ownerId?: string | { _id: string; name?: string; email?: string };
}

export interface ContractBillingRow {
  _id: string;
  kind: 'instalment' | 'milestone' | 'overage';
  label: string;
  amount?: number;
  percent?: number;
  dueDate?: string;
  milestoneId?: string;
  periodStart?: string;
  periodEnd?: string;
  hours?: number;
  rate?: number;
  status: 'scheduled' | 'invoicing' | 'invoiced' | 'cancelled';
  invoiceId?: string;
  invoicedAt?: string;
  billedAmount: number;
  invoice: { _id: string; number: string; status: string; total: number; amountPaid?: number } | null;
  milestone: { _id: string; name: string; status: string; done: boolean } | null;
}

export interface ContractBilling {
  mode: 'cycle' | 'manual' | null;
  overageRate: number | null;
  /** More projects whose time counts toward the included hours, and time on the contract's tickets (AUT-300). */
  hoursSources?: { projectIds: string[]; fromTickets: boolean };
  rows: ContractBillingRow[];
  billedByCurrency: Array<{ currency: string; value: number }>;
  paidByCurrency: Array<{ currency: string; value: number }>;
  billedThisTerm: number;
  remaining: number;
  upcoming: number;
  currency: string;
}

/** A row typed into the schedule by hand: an amount or a percent, due on a date or when a milestone is done. */
export type ContractBillingRowInput = {
  kind?: 'instalment' | 'milestone';
  label: string;
  amount?: number;
  percent?: number;
  dueDate?: string;
  milestoneId?: string;
};

export interface ContractSettings {
  requireSignatureToActivate: boolean;
  /** An amendment applies only once it is signed (AUT-296). */
  requireSignedAmendments?: boolean;
  /** Days before the notice deadline that renewal reminders go out (AUT-139). */
  renewalReminderDays: number[];
  renewalDealsEnabled: boolean;
  /** Renewals that raise the value go through the contract approval chain (AUT-302). */
  renewalsNeedApproval?: boolean;
  renewalDealLeadDays: number;
  renewalPipelineId: string | null;
}

export interface ContractTerms {
  value?: number;
  endDate?: string | null;
  hoursIncluded?: number | null;
  hourlyRate?: number | null;
}

export interface ContractAmendment {
  _id: string;
  number: number;
  status: 'draft' | 'approved' | 'cancelled';
  reason: string;
  effectiveDate: string;
  changes: { valueDelta?: number; endDate?: string; hoursDelta?: number; hourlyRate?: number; scope?: string };
  document?: { url: string; originalName: string; sha256?: string };
  source: 'manual' | 'change_request';
  changeRequestKey?: string;
  before?: ContractTerms;
  after?: ContractTerms;
  createdAt: string;
  approvedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  /** The amendment's own signing round (AUT-296). */
  signing?: {
    status: 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';
    sentAt?: string;
    signatures: Array<{ signatoryId: string; side: 'company' | 'customer'; name: string; typedName: string; signedAt: string }>;
    declinedBy?: string;
    declineReason?: string;
    cancelReason?: string;
    certificateUrl?: string;
    signedCopyUrl?: string;
  };
}

/** An amendment sent to a customer signer, as the portal shows it (AUT-296). */
export interface CustomerAmendmentView {
  _id: string;
  number: number;
  reason: string;
  effectiveDate: string;
  status: 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';
  message?: string;
  document: { url: string; originalName: string; sha256: string } | null;
  yourTurn: boolean;
  youSigned: string | null;
  signers: Array<{ name: string; side: 'company' | 'customer'; signedAt: string | null }>;
  signedCopyUrl: string | null;
  declineReason?: string;
}

export interface ContractDocument {
  _id: string;
  version: number;
  url: string;
  originalName: string;
  mimeType: string;
  size: number;
  sha256: string;
  note?: string;
  source: 'upload' | 'signed_outside' | 'certificate' | 'signed_copy';
  locked: boolean;
  uploadedAt: string;
}

export interface ContractSignatory {
  _id: string;
  side: 'company' | 'customer';
  userId?: string;
  customerUserId?: string;
  crmContactId?: string;
  name: string;
  email: string;
  order: number;
}

export interface ContractSigning {
  status: 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';
  via: 'portal' | 'outside';
  documentId: string;
  documentVersion: number;
  sha256: string;
  message?: string;
  sentAt?: string;
  signatures: Array<{ signatoryId: string; side: 'company' | 'customer'; name: string; typedName: string; signedAt: string; ip?: string }>;
  declinedBy?: string;
  declineReason?: string;
  cancelReason?: string;
  outsideReason?: string;
  completedAt?: string;
  certificateUrl?: string;
  /** The agreement with the signature page and audit trail appended (AUT-294). */
  signedCopyUrl?: string;
  signedCopySha256?: string;
  events: Array<{ at: string; action: string; by?: string; detail?: string; ip?: string }>;
}

export interface ContractSignatoryCandidates {
  company: Array<{ userId: string; name: string; email: string }>;
  customer: Array<{ customerUserId: string; name: string; email: string }>;
  /** CRM contacts with an email and no portal account; they sign by a personal emailed link (AUT-295). */
  contacts?: Array<{ crmContactId: string; name: string; email: string }>;
  hasCustomerOrg: boolean;
}

/** An agreement as its customer signer sees it in the portal (AUT-137). */
export interface CustomerAgreementView {
  _id: string;
  title: string;
  company: string;
  status: 'sent' | 'partially_signed' | 'signed' | 'declined' | null;
  sentAt?: string;
  message?: string;
  document: { url: string; originalName: string; version: number; sha256: string } | null;
  yourTurn: boolean;
  youSigned: string | null;
  signers: Array<{ name: string; side: 'company' | 'customer'; signedAt: string | null }>;
  certificateUrl: string | null;
  signedCopyUrl?: string | null;
  declineReason?: string;
  amendments?: CustomerAmendmentView[];
}

export const customerContractsApi = {
  list: (token: string) => api.get<CustomerAgreementView[]>('/customer/contracts', token),
  get: (id: string, token: string) => api.get<CustomerAgreementView>(`/customer/contracts/${id}`, token),
  sign: (id: string, body: { typedName: string; consent: boolean }, token: string) =>
    api.post<CustomerAgreementView>(`/customer/contracts/${id}/sign`, body, token),
  decline: (id: string, reason: string, token: string) =>
    api.post<CustomerAgreementView>(`/customer/contracts/${id}/decline`, { reason }, token),
  signAmendment: (id: string, amendmentId: string, body: { typedName: string; consent: boolean }, token: string) =>
    api.post<CustomerAmendmentView>(`/customer/contracts/${id}/amendments/${amendmentId}/sign`, body, token),
  declineAmendment: (id: string, amendmentId: string, reason: string, token: string) =>
    api.post<CustomerAmendmentView>(`/customer/contracts/${id}/amendments/${amendmentId}/decline`, { reason }, token),
};

export interface ContractPlaybookRule {
  _id?: string;
  title: string;
  rule: string;
  severity: 'amber' | 'red';
  fallback?: string;
  /** Contract kinds the rule is for (AUT-304); none = every kind. */
  kinds?: string[];
}

export interface ContractReviewPlaybook {
  rules: Array<ContractPlaybookRule & { _id: string }>;
  redFlagApproverIds: string[];
}

export interface ContractReview {
  _id: string;
  documentId: string;
  documentVersion: number;
  comparedVersion: number | null;
  summary: string;
  terms: Array<{ field: string; label: string; value: unknown; quote: string; page: number | null; verified: boolean | null; applicable: boolean; appliedAt?: string }>;
  flags: Array<{ ruleId: string; ruleTitle: string; level: 'green' | 'amber' | 'red'; clause: string; page: number | null; explanation: string; fallback: string }>;
  obligations: Array<{ title: string; party: 'us' | 'customer'; recurrence: 'once' | 'monthly' | 'quarterly' | 'annual'; due: string | null; quote: string }>;
  changes: Array<{ summary: string; before: string; after: string }>;
  createdAt: string;
}

export type ObligationState = 'upcoming' | 'due_soon' | 'missed' | 'done' | 'cancelled';

export interface ContractObligation {
  _id: string;
  title: string;
  party: 'us' | 'customer';
  kind: 'status_report' | 'offboarding' | 'other';
  recurrence: 'once' | 'monthly' | 'quarterly' | 'annual';
  dueDate: string;
  ownerId: string | null;
  evidenceUrl: string | null;
  status: 'open' | 'done' | 'cancelled';
  state: ObligationState;
  history: Array<{ dueDate: string; outcome: 'done' | 'missed'; at: string; evidenceUrl?: string; note?: string }>;
}

export interface ContractObligationInput {
  _id?: string;
  title: string;
  party: 'us' | 'customer';
  kind?: 'status_report' | 'offboarding' | 'other';
  recurrence: 'once' | 'monthly' | 'quarterly' | 'annual';
  dueDate: string;
  ownerId?: string | null;
  evidenceUrl?: string | null;
  status?: 'cancelled';
}

export interface ContractSlaCreditRule {
  priority: 'low' | 'medium' | 'high' | 'urgent';
  breach: 'first_response' | 'resolution';
  percent: number;
}

export interface ContractSlaCredit {
  _id: string;
  month: string;
  breaches: number;
  percent: number;
  amount: number;
  currency: string;
  status: 'owed' | 'applied' | 'waived';
  appliedAs: 'credit_note' | 'next_invoice' | null;
  invoiceId: string | null;
  reason: string | null;
}

export interface ContractObligations {
  /** The contract's sent invoices, any of which can take a credit note (AUT-303). */
  invoices?: Array<{ _id: string; number: string; status: string; total: number; currency: string; issueDate: string }>;
  obligations: ContractObligation[];
  slaCreditRules: ContractSlaCreditRule[];
  slaCreditCapPercent: number | null;
  slaMonthlyFee: number | null;
  /** Percent of the monthly fee per Monitor SLO missed that month (AUT-431). */
  sloCreditPercent?: number | null;
  monthlyFee: number;
  currency: string;
  slaCredits: ContractSlaCredit[];
}

export interface ContractSlaReport {
  month: string;
  ended: boolean;
  tickets: number;
  breaches: Array<{ ticketId: string; subject: string; priority: string; breach: 'first_response' | 'resolution'; dueAt: string; metAt: string | null; percent: number }>;
  /** Monitor SLOs of the client's projects that missed their target (AUT-431). */
  sloBreaches?: Array<{ sloId: string; name: string; project: string; objective: string; target: number; value: number; percent: number }>;
  percent: number;
  cap: number | null;
  cappedPercent: number;
  monthlyFee: number;
  amount: number;
  currency: string;
  credit: ContractSlaCredit | null;
}

/** A contract of the customer's own organisation, as the portal shows it (AUT-141). */
export interface PortalAgreementSummary {
  _id: string;
  title: string;
  kind: string;
  status: 'active' | 'expired' | 'cancelled';
  value: number;
  currency: string;
  billingCycle: string;
  startDate: string;
  endDate: string | null;
  autoRenew: boolean;
  renewalDate: string | null;
  noticeDeadline: string | null;
  daysToNotice: number | null;
  daysToRenewal: number | null;
  signed: boolean;
  hours: {
    included: number;
    used: number;
    remaining: number;
    percentUsed: number;
    periodStart: string;
    periodEnd: string | null;
    history: Array<{ periodStart: string; periodEnd: string | null; used: number }>;
  } | null;
  sla: { name: string; targets: Array<{ priority: string; firstResponseMinutes: number; resolutionMinutes: number }> } | null;
}

export interface PortalAgreementDetail extends PortalAgreementSummary {
  obligations?: Array<{ _id: string; title: string; party: 'us' | 'customer'; recurrence: string; dueDate: string; state: ObligationState }>;
  slaReports?: Array<{
    month: string;
    ended: boolean;
    tickets: number;
    breaches: Array<{ subject: string; priority: string; breach: 'first_response' | 'resolution'; dueAt: string; metAt: string | null }>;
    creditPercent: number;
    creditAmount: number;
    currency: string;
    creditStatus: 'owed' | 'applied' | 'waived' | null;
  }>;
  documents: Array<{ label: string; url: string; originalName: string; version?: number }>;
  invoices: Array<{
    _id: string;
    number: string;
    status: 'sent' | 'paid' | 'overdue';
    issueDate: string;
    dueDate: string | null;
    currency: string;
    total: number;
    amountPaid: number;
    balance: number;
    payUrl: string | null;
  }>;
}

export const portalAgreementsApi = {
  list: (token: string) => api.get<PortalAgreementSummary[]>('/customer/contracts/agreements', token),
  get: (id: string, token: string) => api.get<PortalAgreementDetail>(`/customer/contracts/agreements/${id}`, token),
  request: (id: string, body: { type: 'renewal' | 'change'; message?: string }, token: string) =>
    api.post<{ requested: string; activityId: string | null }>(`/customer/contracts/agreements/${id}/request`, body, token),
};

export interface SlaPolicy {
  _id: string;
  name: string;
  enabled: boolean;
  targets?: Array<{ priority: string; firstResponseMinutes: number; resolutionMinutes: number }>;
  /** Made by the system and nobody has confirmed its targets yet (AUT-252). */
  needsReview?: boolean;
}

export interface CrmWebhook {
  _id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  secret?: string;
  /** AUT-442: failed attempts in a row, when it was paused for failing, and how the last delivery went. */
  consecutiveFailures?: number;
  autoPausedAt?: string | null;
  lastDeliveryAt?: string | null;
  lastDeliveryOk?: boolean | null;
}

/** One event sent to a webhook (AUT-442). `body` is only returned for a single delivery. */
export interface CrmWebhookDelivery {
  _id: string;
  webhookId: string;
  event: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  lastDurationMs: number | null;
  deliveredAt: string | null;
  test: boolean;
  resentFrom: string | null;
  createdAt: string;
  body?: string;
}

export interface ServiceTicketComment {
  authorId?: string;
  authorName?: string;
  body: string;
  internal: boolean;
  createdAt: string;
}

export interface ServiceTicketEscalation {
  kind: 'manual' | 'auto' | 'defect';
  fromLevel?: string;
  toLevel?: string;
  reason?: string;
  trigger?: 'sla_response' | 'sla_resolution';
  dueAt?: string;
  toAssigneeId?: string | { _id: string; name?: string };
  issueId?: string;
  issueKey?: string;
  byName?: string;
  at: string;
}

export interface ServiceTicket {
  _id: string;
  subject: string;
  description?: string;
  status: string;
  priority: string;
  queue: string;
  assigneeId?: string | { _id: string; name?: string; email?: string };
  accountId?: string | { _id: string; name?: string };
  contactId?: string | { _id: string; name?: string; email?: string };
  /** false = internal, never shown to the customer (AUT-101). */
  customerVisible?: boolean;
  contractId?: string | { _id: string; title?: string };
  slaPolicyId?: string;
  firstResponseDueAt?: string;
  resolutionDueAt?: string;
  firstRespondedAt?: string;
  resolvedAt?: string;
  customerRequestId?: string;
  linkedIssueId?: string | { _id: string; key?: string; title?: string };
  projectId?: string | { _id: string; name?: string; key?: string };
  customerOrgId?: string;
  workClassification?: 'billable_change' | 'fix';
  csatScore?: number;
  supportLevel?: string;
  /** Affected configuration items and assets; incidents and the incident a ticket is grouped under (AUT-208). */
  affectedCiIds?: Array<string | { _id: string; ciKey: string; name: string }>;
  affectedAssetIds?: Array<string | { _id: string; assetTag: string; name: string }>;
  isIncident?: boolean;
  /** Support for this customer ends on this day: the renewal was lost (AUT-299). */
  supportEndsOn?: string;
  parentTicketId?: string | { _id: string; subject: string; status: string } | null;
  escalations?: ServiceTicketEscalation[];
  comments?: ServiceTicketComment[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SupportLevel {
  key: string;
  name: string;
  teamIds: string[];
  autoBeforeBreachMinutes: number | null;
}

export interface KbArticle {
  _id: string;
  title: string;
  slug: string;
  category: string;
  body: string;
  published: boolean;
}

export interface QuoteTemplate {
  title: string;
  accentColor: string;
  showSummary: boolean;
  showHours: boolean;
  showAcceptance: boolean;
  acceptanceText: string;
  signatoryCaption: string;
  customerCaption: string;
  validityText: string;
  noEndDateText: string;
  terms: string;
  footer: string;
}

export const crmApi = {
  dashboard: (token: string) => api.get('/crm/dashboard', token),
  executiveMetrics: (token: string) => api.get('/crm/executive-metrics', token),
  listAccounts: (token: string, params?: { search?: string; type?: string; page?: number; limit?: number }) => {
    const p = new URLSearchParams();
    if (params?.search) p.set('search', params.search);
    if (params?.type) p.set('type', params.type);
    if (params?.page) p.set('page', String(params.page));
    if (params?.limit) p.set('limit', String(params.limit));
    const q = p.toString() ? `?${p}` : '';
    return api.get<{ data: CrmAccount[]; total: number }>(`/crm/accounts${q}`, token);
  },
  getAccount: (id: string, token: string) => api.get<CrmAccount>(`/crm/accounts/${id}`, token),
  getAccount360: (id: string, token: string) => api.get(`/crm/accounts/${id}/360`, token),
  createAccount: (data: Partial<CrmAccount>, token: string) => api.post<CrmAccount>('/crm/accounts', data, token),
  updateAccount: (id: string, data: Partial<CrmAccount>, token: string) => api.patch(`/crm/accounts/${id}`, data, token),
  deleteAccount: (id: string, token: string) => api.delete(`/crm/accounts/${id}`, token),
  linkProject: (accountId: string, projectId: string, token: string) =>
    api.post(`/crm/accounts/${accountId}/link-project`, { projectId }, token),
  listCustomerOrgs: (token: string) => api.get<{ _id: string; name: string; contactEmail?: string; status?: string }[]>('/crm/customer-orgs', token),
  listContacts: (token: string, params?: { accountId?: string; customerOrgId?: string; search?: string; origin?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<CrmContact[]>(`/crm/contacts${q}`, token);
  },
  createContact: (data: Partial<CrmContact>, token: string) => api.post('/crm/contacts', data, token),
  contactPortalUsers: (token: string) => api.get<Array<{ _id: string; name: string; email: string }>>('/crm/contacts/portal-users', token),
  updateContact: (id: string, data: Partial<CrmContact>, token: string) => api.patch(`/crm/contacts/${id}`, data, token),
  deleteContact: (id: string, token: string) => api.delete(`/crm/contacts/${id}`, token),
  listLeads: (
    token: string,
    params?: {
      status?: string;
      source?: string;
      assigneeId?: string;
      serviceInterest?: string;
      search?: string;
      page?: number;
      limit?: number;
      mine?: boolean;
      campaignId?: string;
      unlinked?: boolean;
      territoryId?: string;
    }
  ) => {
    const p = new URLSearchParams();
    if (params?.territoryId) p.set('territoryId', params.territoryId);
    if (params?.status) p.set('status', params.status);
    if (params?.source) p.set('source', params.source);
    if (params?.assigneeId) p.set('assigneeId', params.assigneeId);
    if (params?.serviceInterest) p.set('serviceInterest', params.serviceInterest);
    if (params?.search) p.set('search', params.search);
    if (params?.page) p.set('page', String(params.page));
    if (params?.limit) p.set('limit', String(params.limit));
    if (params?.mine) p.set('mine', '1');
    if (params?.campaignId) p.set('campaignId', params.campaignId);
    if (params?.unlinked) p.set('unlinked', '1');
    const q = p.toString();
    return api.get<CrmLeadList>(`/crm/leads${q ? `?${q}` : ''}`, token);
  },
  getLeadStats: (token: string) => api.get<CrmLeadStats>('/crm/leads/stats', token),
  getLead: (id: string, token: string) => api.get<CrmLead>(`/crm/leads/${id}`, token),
  createLead: (data: Partial<CrmLead> & { ignoreDuplicates?: boolean }, token: string) =>
    api.post<CrmLead>('/crm/leads', data, token),
  checkLeadDuplicates: (data: Partial<CrmLead> & { excludeId?: string }, token: string) =>
    api.post<LeadDuplicateResult>('/crm/leads/duplicates', data, token),
  getLeadDuplicates: (id: string, token: string) => api.get<LeadDuplicateResult>(`/crm/leads/${id}/duplicates`, token),
  mergeLead: (id: string, sourceId: string, token: string) =>
    api.post<CrmLead>(`/crm/leads/${id}/merge`, { sourceId }, token),
  updateLead: (id: string, data: Partial<CrmLead>, token: string) => api.patch<CrmLead>(`/crm/leads/${id}`, data, token),
  deleteLead: (id: string, token: string) => api.delete(`/crm/leads/${id}`, token),
  convertLead: (
    id: string,
    body:
      | {
          pipelineId?: string;
          customerOrgId?: string;
          dealValue?: number;
          expectedCloseDate?: string;
          createProject?: boolean;
          /** Project manager of the new project; required with createProject. */
          projectLeadId?: string;
          projectName?: string;
          projectKey?: string;
          createPortalOrg?: boolean;
          portalOrg?: {
            name?: string;
            contactEmail?: string;
            contactPhone?: string;
            description?: string;
            adminName?: string;
            adminEmail?: string;
          };
          ignoreDuplicates?: boolean;
        }
      | string
      | undefined,
    token: string
  ) => {
    const payload =
      typeof body === 'string' || body === undefined ? { pipelineId: body } : body;
    return api.post<{
      deal?: { _id: string };
      customerOrg?: CustomerOrg;
      handoff?: CommercialHandoffResult;
    }>(`/crm/leads/${id}/convert`, payload, token);
  },
  listDeals: (
    token: string,
    params?: { status?: string; unlinked?: boolean; ownerId?: string; search?: string; pipelineId?: string; territoryId?: string }
  ) => {
    const p = new URLSearchParams();
    if (params?.territoryId) p.set('territoryId', params.territoryId);
    if (params?.status) p.set('status', params.status);
    if (params?.unlinked) p.set('unlinked', '1');
    if (params?.ownerId) p.set('ownerId', params.ownerId);
    if (params?.search) p.set('search', params.search);
    if (params?.pipelineId) p.set('pipelineId', params.pipelineId);
    const q = p.toString();
    return api.get<CrmDeal[]>(`/crm/deals${q ? `?${q}` : ''}`, token);
  },
  getDeal: (id: string, token: string) => api.get<CrmDealDetail>(`/crm/deals/${id}`, token),
  createDeal: (data: Partial<CrmDeal>, token: string) => api.post<CrmDeal>('/crm/deals', data, token),
  updateDeal: (id: string, data: Partial<CrmDeal> & { undoRenewal?: boolean }, token: string) => api.patch<CrmDeal>(`/crm/deals/${id}`, data, token),
  deleteDeal: (id: string, token: string) => api.delete(`/crm/deals/${id}`, token),
  moveDealStage: (id: string, stageId: string, token: string, extra?: { lossReason?: string; winReason?: string; undoRenewal?: boolean }) =>
    api.post(`/crm/deals/${id}/move-stage`, { stageId, ...extra }, token),
  stageRules: (token: string) => api.get<CrmStageRules>('/crm/stage-rules', token),
  salesTargets: (period: string, token: string) => api.get<SalesTargetList>(`/crm/targets?period=${encodeURIComponent(period)}`, token),
  mySalesTargets: (period: string, token: string) => api.get<SalesTargetList>(`/crm/targets/mine?period=${encodeURIComponent(period)}`, token),
  createSalesTarget: (data: Record<string, unknown>, token: string) => api.post('/crm/targets', data, token),
  updateSalesTarget: (id: string, data: Record<string, unknown>, token: string) => api.patch(`/crm/targets/${id}`, data, token),
  deleteSalesTarget: (id: string, token: string) => api.delete(`/crm/targets/${id}`, token),
  listTerritories: (token: string) => api.get<CrmTerritory[]>('/crm/territories', token),
  createTerritory: (data: Partial<CrmTerritoryInput>, token: string) => api.post<CrmTerritory>('/crm/territories', data, token),
  updateTerritory: (id: string, data: Partial<CrmTerritoryInput>, token: string) => api.patch<CrmTerritory>(`/crm/territories/${id}`, data, token),
  deleteTerritory: (id: string, token: string) => api.delete(`/crm/territories/${id}`, token),
  reorderTerritories: (ids: string[], token: string) => api.put<CrmTerritory[]>('/crm/territories/order', { ids }, token),
  recalculateTerritories: (token: string) => api.post<{ leads: number; deals: number }>('/crm/territories/recalculate', {}, token),
  leadAssignment: (token: string) => api.get<CrmAssignmentSettings>('/crm/lead-assignment', token),
  /** Free and throwaway email domains (AUT-273): the company's own additions and allowed domains. */
  emailDomains: (token: string) => api.get<CrmEmailDomains>('/crm/email-domains', token),
  saveEmailDomains: (body: Pick<CrmEmailDomains, 'free' | 'disposable' | 'allowed'>, token: string) => api.put<CrmEmailDomains>('/crm/email-domains', body, token),
  saveLeadAssignment: (rules: CrmAssignmentRule[], token: string) => api.put<CrmAssignmentSettings>('/crm/lead-assignment', { rules }, token),
  runLeadAssignment: (token: string) => api.post<{ assigned: number; unmatched: number }>('/crm/lead-assignment/run', {}, token),
  saveStageRules: (data: Partial<Pick<CrmStageRules, 'leads' | 'deals'>>, token: string) => api.put<CrmStageRules>('/crm/stage-rules', data, token),
  retryQuoteHandoff: (id: string, token: string) =>
    api.post<{ quote: CrmQuote; handoff: { status: 'done' | 'failed'; failedStep?: QuoteHandoffStep; error?: string } }>(`/crm/quotes/${id}/handoff/retry`, {}, token),
  quoteResponseLink: (id: string, token: string) => api.get<{ url: string }>(`/crm/quotes/${id}/response-link`, token),
  simulateQuote: (input: QuoteSimInput, token: string) => api.post<QuoteSimulation>('/crm/quotes/simulate', input, token),
  simulatorSettings: (token: string) => api.get<QuoteSimulatorSettings>('/crm/simulator-settings', token),
  saveSimulatorSettings: (data: Partial<QuoteSimulatorSettings>, token: string) => api.put<QuoteSimulatorSettings>('/crm/simulator-settings', data, token),
  quoteTeam: (id: string, token: string) => api.get<QuoteReservation[]>(`/crm/quotes/${id}/team`, token),
  reserveQuoteTeam: (id: string, data: Pick<QuoteSimInput, 'team' | 'delayWeeks' | 'contractors'> & { keepUntil?: string }, token: string) =>
    api.post<QuoteReservation[]>(`/crm/quotes/${id}/team`, data, token),
  releaseQuoteTeam: (id: string, token: string) => api.delete<QuoteReservation[]>(`/crm/quotes/${id}/team`, token),
  discountPolicy: (token: string) => api.get<CrmDiscountPolicy>('/crm/discount-policy', token),
  saveDiscountPolicy: (data: Partial<Pick<CrmDiscountPolicy, 'enabled' | 'defaultMaxPercent' | 'roleLimits' | 'levelLimits'>>, token: string) =>
    api.put<CrmDiscountPolicy>('/crm/discount-policy', data, token),
  createProjectFromDeal: (id: string, data: { name: string; key: string; templateId?: string; leadId: string }, token: string) =>
    api.post(`/crm/deals/${id}/create-project`, data, token),
  getForecast: (token: string) => api.get('/crm/deals/forecast', token),
  listPipelines: (token: string) => api.get<CrmPipeline[]>('/crm/pipelines', token),
  createPipeline: (data: Record<string, unknown>, token: string) => api.post<CrmPipeline>('/crm/pipelines', data, token),
  updatePipeline: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<CrmPipeline>(`/crm/pipelines/${id}`, data, token),
  deletePipeline: (id: string, token: string) => api.delete(`/crm/pipelines/${id}`, token),
  listQuotes: (
    token: string,
    opts?: { dealId?: string; leadId?: string; accountId?: string; customerOrgId?: string }
  ) => {
    const p = new URLSearchParams();
    if (opts?.dealId) p.set('dealId', opts.dealId);
    if (opts?.leadId) p.set('leadId', opts.leadId);
    if (opts?.customerOrgId) p.set('customerOrgId', opts.customerOrgId);
    if (opts?.accountId) p.set('accountId', opts.accountId);
    const q = p.toString();
    return api.get<CrmQuote[]>(`/crm/quotes${q ? `?${q}` : ''}`, token);
  },
  getQuote: (id: string, token: string) => api.get<CrmQuote>(`/crm/quotes/${id}`, token),
  createQuote: (
    data: {
      dealId?: string;
      leadId?: string;
      accountId?: string;
      title?: string;
      lineItems?: unknown[];
      currency?: string;
      notes?: string;
      issueDate?: string;
      validUntil?: string;
      discountPercent?: number;
      taxCode?: string;
      projectId?: string | null;
      createDeliveryIssues?: boolean;
      optionalSections?: string[];
    },
    token: string
  ) => api.post('/crm/quotes', data, token),
  updateQuote: (id: string, data: Record<string, unknown>, token: string) => api.patch(`/crm/quotes/${id}`, data, token),
  deleteQuote: (id: string, token: string) => api.delete(`/crm/quotes/${id}`, token),
  /** A new draft copied from any quotation, optionally at one new hourly rate (AUT-371). */
  duplicateQuote: (id: string, body: { issueDate: string; validUntil?: string; title?: string; hourlyRate?: number }, token: string) =>
    api.post<CrmQuote>(`/crm/quotes/${id}/duplicate`, body, token),
  sendQuote: (
    id: string,
    body: { toEmail: string; message?: string; attachPdf?: boolean } | string,
    token: string
  ) => {
    const payload = typeof body === 'string' ? { toEmail: body } : body;
    return api.post(`/crm/quotes/${id}/send`, payload, token);
  },
  // AUT-251: quotation PDFs and the quote template are made on the server.
  downloadQuotePdf: (id: string, filename: string, token: string) => downloadProtectedFile(`/crm/quotes/${id}/pdf?download=1`, token, filename),
  quoteTemplate: (token: string) => api.get<{ template: QuoteTemplate; saved: Partial<QuoteTemplate> }>('/crm/settings/quote-template', token),
  saveQuoteTemplate: (data: Partial<QuoteTemplate>, token: string) => api.put<{ template: QuoteTemplate; saved: Partial<QuoteTemplate> }>('/crm/settings/quote-template', data, token),
  listContracts: (token: string, opts?: { accountId?: string; customerOrgId?: string; kind?: string; status?: string; renewingWithinDays?: number }) => {
    const p = new URLSearchParams();
    if (opts?.accountId) p.set('accountId', opts.accountId);
    if (opts?.customerOrgId) p.set('customerOrgId', opts.customerOrgId);
    if (opts?.kind) p.set('kind', opts.kind);
    if (opts?.status) p.set('status', opts.status);
    if (opts?.renewingWithinDays != null) p.set('renewingWithinDays', String(opts.renewingWithinDays));
    const q = p.toString();
    return api.get<CrmContract[]>(`/crm/contracts${q ? `?${q}` : ''}`, token);
  },
  createContract: (data: Partial<CrmContract> & { startDate?: string; customerOrgId?: string; accountId?: string }, token: string) =>
    api.post('/crm/contracts', data, token),
  updateContract: (id: string, data: Partial<CrmContract>, token: string) =>
    api.patch(`/crm/contracts/${id}`, data, token),
  deleteContract: (id: string, token: string) => api.delete(`/crm/contracts/${id}`, token),
  getContractBurnDown: (id: string, token: string) => api.get(`/crm/contracts/${id}/burn-down`, token),
  listActivities: (
    token: string,
    params?: {
      relatedType?: string;
      relatedId?: string;
      type?: string;
      mine?: boolean;
      overdue?: boolean;
      completed?: string;
    }
  ) => {
    const p = new URLSearchParams();
    if (params?.relatedType) p.set('relatedType', params.relatedType);
    if (params?.relatedId) p.set('relatedId', params.relatedId);
    if (params?.type) p.set('type', params.type);
    if (params?.mine) p.set('mine', '1');
    if (params?.overdue) p.set('overdue', '1');
    if (params?.completed) p.set('completed', params.completed);
    const q = p.toString() ? `?${p}` : '';
    return api.get<CrmActivity[]>(`/crm/activities${q}`, token);
  },
  createActivity: (data: Partial<CrmActivity> & { relatedType?: string; relatedId?: string; assigneeId?: string }, token: string) =>
    api.post('/crm/activities', data, token),
  updateActivity: (
    id: string,
    data: Partial<Omit<CrmActivity, 'completedAt'>> & { dueAt?: string; assigneeId?: string; completed?: boolean },
    token: string
  ) =>
    api.patch(`/crm/activities/${id}`, data, token),
  completeActivity: (id: string, token: string) => api.post(`/crm/activities/${id}/complete`, {}, token),
  deleteActivity: (id: string, token: string) => api.delete(`/crm/activities/${id}`, token),
  listCampaigns: (token: string, params?: { status?: string; search?: string }) => {
    const p = new URLSearchParams();
    if (params?.status) p.set('status', params.status);
    if (params?.search) p.set('search', params.search);
    const q = p.toString() ? `?${p}` : '';
    return api.get<CrmCampaign[]>(`/crm/campaigns${q}`, token);
  },
  getCampaign: (id: string, token: string) => api.get<CrmCampaign>(`/crm/campaigns/${id}`, token),
  createCampaign: (data: Partial<CrmCampaign>, token: string) => api.post<CrmCampaign>('/crm/campaigns', data, token),
  updateCampaign: (id: string, data: Partial<CrmCampaign>, token: string) =>
    api.patch<CrmCampaign>(`/crm/campaigns/${id}`, data, token),
  deleteCampaign: (id: string, token: string) => api.delete(`/crm/campaigns/${id}`, token),
  listWebhooks: (token: string) => api.get<CrmWebhook[]>('/crm/webhooks', token),
  createWebhook: (data: { name: string; url: string; events: string[] }, token: string) =>
    api.post<CrmWebhook>('/crm/webhooks', data, token),
  deleteWebhook: (id: string, token: string) => api.delete(`/crm/webhooks/${id}`, token),
  updateWebhook: (id: string, data: Partial<Pick<CrmWebhook, 'name' | 'url' | 'events' | 'enabled'>>, token: string) =>
    api.patch<CrmWebhook>(`/crm/webhooks/${id}`, data, token),
  listWebhookDeliveries: (id: string, token: string, status?: CrmWebhookDelivery['status']) =>
    api.get<CrmWebhookDelivery[]>(`/crm/webhooks/${id}/deliveries${status ? `?status=${status}` : ''}`, token),
  getWebhookDelivery: (id: string, deliveryId: string, token: string) =>
    api.get<CrmWebhookDelivery>(`/crm/webhooks/${id}/deliveries/${deliveryId}`, token),
  resendWebhookDelivery: (id: string, deliveryId: string, token: string) =>
    api.post<CrmWebhookDelivery>(`/crm/webhooks/${id}/deliveries/${deliveryId}/resend`, {}, token),
  testWebhook: (id: string, token: string) => api.post<CrmWebhookDelivery>(`/crm/webhooks/${id}/test`, {}, token),
};

/** Contracted value per customer by month, per currency (AUT-297). */
export interface ContractedValueReport {
  months: string[];
  rows: Array<{ customer: { type: 'account' | 'customer' | 'none'; id: string | null; name: string }; currency: string; values: number[] }>;
  totals: Array<{ currency: string; values: number[] }>;
}

export const contractsApi = {
  dashboard: (token: string) => api.get('/contracts/dashboard', token),
  contractedValue: (token: string, range: { from?: string; to?: string } = {}) => {
    const p = new URLSearchParams();
    if (range.from) p.set('from', range.from);
    if (range.to) p.set('to', range.to);
    return api.get<ContractedValueReport>(`/contracts/reports/contracted-value${p.toString() ? `?${p}` : ''}`, token);
  },
  list: (token: string, opts?: { accountId?: string; kind?: string; status?: string; renewingWithinDays?: number }) => {
    const p = new URLSearchParams();
    if (opts?.accountId) p.set('accountId', opts.accountId);
    if (opts?.kind) p.set('kind', opts.kind);
    if (opts?.status) p.set('status', opts.status);
    if (opts?.renewingWithinDays != null) p.set('renewingWithinDays', String(opts.renewingWithinDays));
    const q = p.toString();
    return api.get<CrmContract[]>(`/contracts${q ? `?${q}` : ''}`, token);
  },
  get: (id: string, token: string) => api.get<CrmContract>(`/contracts/${id}`, token),
  create: (data: Partial<CrmContract> & { startDate: string; accountId: string }, token: string) =>
    api.post<CrmContract>('/contracts', data, token),
  update: (id: string, data: Partial<CrmContract>, token: string) => api.patch<CrmContract>(`/contracts/${id}`, data, token),
  remove: (id: string, token: string) => api.delete(`/contracts/${id}`, token),
  burnDown: (id: string, token: string) =>
    api.get<{ hoursUsed: number; hoursRemaining: number; percentUsed: number; contract: CrmContract }>(
      `/contracts/${id}/burn-down`,
      token
    ),
  listSla: (token: string) => api.get<SlaPolicy[]>('/contracts/sla/policies', token),
  createSla: (data: Record<string, unknown>, token: string) => api.post<SlaPolicy>('/contracts/sla/policies', data, token),
  updateSla: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<SlaPolicy>(`/contracts/sla/policies/${id}`, data, token),
  // Agreement documents and signing (AUT-137)
  settings: (token: string) => api.get<ContractSettings>('/contracts/settings', token),
  updateSettings: (data: Partial<Omit<ContractSettings, 'renewalPipelineId'>> & { renewalPipelineId?: string | null }, token: string) =>
    api.put<ContractSettings>('/contracts/settings', data, token),
  signatoryCandidates: (id: string, token: string) =>
    api.get<ContractSignatoryCandidates>(`/contracts/${id}/signatory-candidates`, token),
  addDocument: (id: string, file: { url: string; originalName: string; mimeType: string; size: number; note?: string }, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/documents`, file, token),
  setSignatories: (
    id: string,
    signatories: Array<{ side: 'company'; userId: string } | { side: 'customer'; customerUserId: string } | { side: 'customer'; crmContactId: string }>,
    token: string
  ) => api.put<CrmContract>(`/contracts/${id}/signatories`, { signatories }, token),
  sendForSignature: (id: string, message: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/signing/send`, { message }, token),
  remindSigner: (id: string, token: string) => api.post<CrmContract>(`/contracts/${id}/signing/remind`, {}, token),
  cancelSignature: (id: string, reason: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/signing/cancel`, { reason }, token),
  countersign: (id: string, typedName: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/signing/countersign`, { typedName, consent: true }, token),
  signedOutside: (
    id: string,
    file: { url: string; originalName: string; mimeType: string; size: number; reason: string },
    token: string
  ) => api.post<CrmContract>(`/contracts/${id}/signed-outside`, file, token),
  // Billing schedule (AUT-140)
  generateBillingSchedule: (id: string, token: string) => api.post<ContractBilling>(`/contracts/${id}/billing-schedule/generate`, {}, token),
  setBillingSchedule: (id: string, rows: ContractBillingRowInput[], token: string) =>
    api.put<ContractBilling>(`/contracts/${id}/billing-schedule`, { rows }, token),
  setOverageRate: (id: string, overageRate: number | null, token: string) =>
    api.put<ContractBilling>(`/contracts/${id}/overage-rate`, { overageRate }, token),
  /** Sends the current terms to the approval chain before activating or sending the contract (AUT-302). */
  submitForApproval: (id: string, token: string) =>
    api.post<{ needed: boolean; steps: string[]; state: 'none' | 'pending' | 'approved' | 'rejected' }>(`/contracts/${id}/submit-for-approval`, {}, token),
  setHoursSources: (id: string, body: { projectIds?: string[]; fromTickets?: boolean }, token: string) =>
    api.put<ContractBilling>(`/contracts/${id}/hours-sources`, body, token),
  // Obligations, SLA credit rules, the monthly SLA report and service credits (AUT-143).
  obligations: (id: string, token: string) => api.get<ContractObligations>(`/contracts/${id}/obligations`, token),
  setObligations: (id: string, obligations: ContractObligationInput[], token: string) =>
    api.put<ContractObligations>(`/contracts/${id}/obligations`, { obligations }, token),
  obligationDone: (id: string, obligationId: string, body: { evidenceUrl?: string; note?: string }, token: string) =>
    api.post<ContractObligations>(`/contracts/${id}/obligations/${obligationId}/done`, body, token),
  setSlaCreditRules: (
    id: string,
    body: { rules: ContractSlaCreditRule[]; slaCreditCapPercent?: number | null; slaMonthlyFee?: number | null; sloCreditPercent?: number | null },
    token: string
  ) =>
    api.put<ContractObligations>(`/contracts/${id}/sla-credit-rules`, body, token),
  slaReport: (id: string, month: string, token: string) => api.get<ContractSlaReport>(`/contracts/${id}/sla-report?month=${encodeURIComponent(month)}`, token),
  recordSlaCredit: (id: string, month: string, token: string) => api.post<ContractObligations>(`/contracts/${id}/sla-credits`, { month }, token),
  applySlaCredit: (id: string, creditId: string, body: { as: 'credit_note' | 'next_invoice'; invoiceId?: string }, token: string) =>
    api.post<ContractObligations>(`/contracts/${id}/sla-credits/${creditId}/apply`, body, token),
  waiveSlaCredit: (id: string, creditId: string, reason: string, token: string) =>
    api.post<ContractObligations>(`/contracts/${id}/sla-credits/${creditId}/waive`, { reason }, token),
  // AI contract review and the clause playbook (AUT-144).
  reviewPlaybook: (token: string) => api.get<ContractReviewPlaybook>('/contracts/review-playbook', token),
  saveReviewPlaybook: (body: { rules?: ContractPlaybookRule[]; redFlagApproverIds?: string[] }, token: string) =>
    api.put<ContractReviewPlaybook>('/contracts/review-playbook', body, token),
  reviews: (id: string, token: string) => api.get<ContractReview[]>(`/contracts/${id}/reviews`, token),
  review: (id: string, body: { documentId?: string; compareToDocumentId?: string }, token: string) =>
    api.post<ContractReview>(`/contracts/${id}/reviews`, body, token),
  applyReviewTerms: (id: string, reviewId: string, fields: string[], token: string) =>
    api.post<CrmContract>(`/contracts/${id}/reviews/${reviewId}/apply`, { fields }, token),
  // Amendments (AUT-138)
  createAmendment: (
    id: string,
    body: {
      reason: string;
      effectiveDate?: string;
      changes: ContractAmendment['changes'];
      document?: { url: string; originalName: string; mimeType: string; size: number };
    },
    token: string
  ) => api.post<CrmContract>(`/contracts/${id}/amendments`, body, token),
  sendAmendmentForSignature: (id: string, amendmentId: string, message: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/signing/send`, { message }, token),
  remindAmendmentSigner: (id: string, amendmentId: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/signing/remind`, {}, token),
  cancelAmendmentSignature: (id: string, amendmentId: string, reason: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/signing/cancel`, { reason }, token),
  countersignAmendment: (id: string, amendmentId: string, typedName: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/signing/countersign`, { typedName, consent: true }, token),
  approveAmendment: (id: string, amendmentId: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/approve`, {}, token),
  cancelAmendment: (id: string, amendmentId: string, reason: string, token: string) =>
    api.post<CrmContract>(`/contracts/${id}/amendments/${amendmentId}/cancel`, { reason }, token),
};

export interface BillingSubscription {
  _id: string;
  name: string;
  planCode?: string;
  status: string;
  billingCycle: string;
  amount: number;
  currency: string;
  seats: number;
  unitPrice: number;
  startDate?: string;
  nextBillingDate?: string;
  endDate?: string;
  autoRenew?: boolean;
  notes?: string;
  accountId: string | { _id: string; name: string };
  contractId?: string;
  /** Tax rule for this subscription's invoices (AUT-149). */
  taxRuleId?: string;
  /** In advance: an invoice bills the period ahead ; in arrears: the period just ended (AUT-152). */
  billingTiming?: 'advance' | 'arrears';
  /** Charges and credits from mid-cycle changes; those without invoiceId wait for the next invoice. */
  pendingAdjustments?: Array<{ _id: string; description: string; amount: number; periodStart?: string; periodEnd?: string; invoiceId?: string }>;
  usage?: { projectIds?: string[]; hourlyRate?: number; includedHours?: number; ticketRate?: number; includedTickets?: number };
}

/** What a seat, price or plan change does now (AUT-152). */
export interface BillingSubscriptionChange {
  from: { seats: number; unitPrice: number; amount: number; planCode: string | null };
  to: { seats: number; unitPrice: number; amount: number; planCode: string | null };
  proration: null | { amount: number; periodStart: string; periodLastDay: string; days: number; periodDays: number; description: string };
  settledOn: 'next_invoice' | 'invoice_now' | null;
  subscription: BillingSubscription | null;
  invoice: BillingInvoice | null;
}

export type BillingInvoiceLineType =
  | 'hourly'
  | 'fixed'
  | 'milestone'
  | 'retainer'
  | 'amc'
  | 'support'
  | 'expense';

export interface BillingInvoiceLine {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
  amount: number;
  billingType?: BillingInvoiceLineType;
  category?: string;
  discountPercent?: number;
  periodStart?: string;
  periodEnd?: string;
  hsnSac?: string;
  /** Unit of the quantity (AUT-269). */
  unit?: string;
  sourceType?: string;
  sourceId?: string;
  taxRuleId?: string;
  taxInclusive?: boolean;
  tax?: number;
  taxComponents?: { name: string; rate: number; amount: number }[];
}

export type InvoiceListFilters = {
  status?: string;
  accountId?: string;
  projectId?: string;
  currency?: string;
  issueFrom?: string;
  issueTo?: string;
  dueFrom?: string;
  dueTo?: string;
  q?: string;
  overdue?: boolean;
};

export interface BillingInvoicePage {
  data: BillingInvoice[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export type AgeingBucket = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90_plus';

export interface ReceivablesAgeing {
  asOf: string;
  buckets: AgeingBucket[];
  rows: ({ accountId: string; accountName: string; currency: string; total: number; invoices: number } & Record<AgeingBucket, number>)[];
  totals: ({ currency: string; total: number } & Record<AgeingBucket, number>)[];
  /** One total in the workspace's base currency (AUT-327): rate date per currency, and currencies with no rate. */
  baseTotal?: { currency: string; total: number; asOf: string; rateDates: Record<string, string>; missing: string[] } & Partial<Record<AgeingBucket, number>>;
}

function invoiceQuery(opts: Record<string, string | number | boolean | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== '' && v !== false) p.set(k, String(v));
  const q = p.toString();
  return q ? `?${q}` : '';
}

export interface PaymentReminderStep {
  offsetDays: number;
  subject: string;
  body: string;
  /** A copy to the account owner, and to the account's CC addresses (AUT-312). */
  copyOwner?: boolean;
  copyCc?: boolean;
}

export interface PaymentReminderSettings {
  enabled: boolean;
  /** Hour of the day reminders go out, in timeZone (AUT-312). */
  sendHour: number;
  timeZone: string;
  steps: PaymentReminderStep[];
  placeholders: string[];
}

export type InvoiceTemplateColumn = 'period' | 'quantity' | 'unitPrice' | 'discount' | 'tax';

/** How the invoice and credit note PDF looks (AUT-155). Empty fields use the company profile. */
export interface InvoiceTemplate {
  title: string;
  creditNoteTitle: string;
  legalName: string;
  address: string;
  taxIds: { label: string; value: string }[];
  logoUrl: string;
  bankDetails: string;
  terms: string;
  footer: string;
  accentColor: string;
  columns: InvoiceTemplateColumn[];
}

export type BillingPaymentMethod = 'bank_transfer' | 'card' | 'cash' | 'cheque' | 'upi' | 'gateway' | 'other';

/** What can be said about a payment when it is recorded (AUT-150). */
export interface BillingPaymentFields {
  date?: string;
  method?: BillingPaymentMethod;
  reference?: string;
  fees?: number;
  taxWithheld?: number;
  bankLedgerAccountId?: string;
  notes?: string;
}

/** One customer payment in the payment register (AUT-150). */
export interface BillingPayment {
  _id: string;
  accountId: string;
  date: string;
  method: BillingPaymentMethod;
  reference?: string;
  currency: string;
  amount: number;
  fees: number;
  taxWithheld: number;
  allocations: { invoiceId: string | { _id: string; number: string }; amount: number; returned?: number; appliedAt: string }[];
  unappliedAmount: number;
  refundedAmount: number;
  refunds: { date: string; amount: number; reference?: string; reason?: string; createdAt: string }[];
  status: 'recorded' | 'reversed' | 'refunded';
  reversedAt?: string;
  reverseReason?: string;
  source: 'manual' | 'gateway' | 'bank_match';
  notes?: string;
  createdAt: string;
}

export interface BillingInvoice {
  _id: string;
  number: string;
  status: string;
  issueDate: string;
  dueDate?: string;
  currency: string;
  subtotal: number;
  taxTotal: number;
  total: number;
  amountPaid: number;
  /** Sum of credit notes against the invoice. */
  amountCredited?: number;
  /** Payment reminders (AUT-154). */
  remindersPaused?: { at: string; reason: string } | null;
  remindersSent?: { offsetDays: number; sentAt: string; to: string; subject: string; cc?: string[]; manual?: boolean }[];
  lines: BillingInvoiceLine[];
  /** Tax by part, e.g. CGST and SGST (AUT-149). */
  taxBreakdown?: { name: string; rate: number; amount: number }[];
  /** Made automatically while no tax rule could be chosen: it can't be sent until the tax is set. */
  taxNeedsReview?: boolean;
  notes?: string;
  taxCode?: string;
  paymentTerms?: string;
  poNumber?: string;
  servicePeriodStart?: string;
  servicePeriodEnd?: string;
  postedToAccounts?: boolean;
  accountId: string | { _id: string; name: string; type?: string; customerOrgId?: string };
  projectId?: string | { _id: string; name?: string; key?: string };
  contractId?: string | { _id: string; title?: string; kind?: string };
  customerOrgId?: string | { _id: string; name?: string; contactEmail?: string };
  subscriptionId?: string;
  /** Why it was voided (AUT-145). */
  voidReason?: string;
  voidedAt?: string;
}

export interface BillingTaxRule {
  _id: string;
  name: string;
  code: string;
  rate: number;
  jurisdiction?: string;
  hsnSac?: string;
  inclusive: boolean;
  /** Parts shown and posted separately, e.g. CGST 9% + SGST 9% (AUT-149). */
  components?: { name: string; rate: number }[];
  enabled: boolean;
  notes?: string;
  /** The workspace default, used when neither the subscription nor the account chooses a rule. */
  isDefault?: boolean;
  /** When the rate applies (AUT-267). */
  validFrom?: string | null;
  validTo?: string | null;
  /** A starter rule: the page its rate was read from and the day it was checked. */
  sourceUrl?: string;
  checkedOn?: string;
}
export type StandardTaxOffer = {
  country: string | null;
  rules: Array<{ key: string; name: string; code: string; rate: number; components?: { name: string; rate: number }[]; jurisdiction?: string; validFrom?: string; note?: string; source: string; checkedOn: string; added: boolean }>;
};

export interface PaymentAccountInfo {
  canChange: boolean;
  account: { provider: 'razorpay' | 'stripe'; mode: 'test' | 'live'; publicKey: string; hasSecret: boolean; hasWebhookSecret: boolean; webhookUrl: string; updatedAt: string } | null;
  usingServerKeys: boolean;
}
export interface PaymentAccountInput {
  provider?: 'razorpay' | 'stripe';
  mode?: 'test' | 'live';
  publicKey?: string;
  secret?: string;
  webhookSecret?: string;
  active?: boolean;
}

export const billingApi = {
  dashboard: (token: string) => api.get('/billing/dashboard', token),
  listSubscriptions: (token: string, opts?: { status?: string; accountId?: string }) => {
    const p = new URLSearchParams();
    if (opts?.status) p.set('status', opts.status);
    if (opts?.accountId) p.set('accountId', opts.accountId);
    const q = p.toString();
    return api.get<BillingSubscription[]>(`/billing/subscriptions${q ? `?${q}` : ''}`, token);
  },
  createSubscription: (data: Record<string, unknown>, token: string) =>
    api.post<BillingSubscription>('/billing/subscriptions', data, token),
  updateSubscription: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<BillingSubscription>(`/billing/subscriptions/${id}`, data, token),
  deleteSubscription: (id: string, token: string) => api.delete(`/billing/subscriptions/${id}`, token),
  /** Change seats, price or plan mid-cycle with proration; `preview` saves nothing (AUT-152). */
  changeSubscription: (
    id: string,
    data: { seats?: number; unitPrice?: number; amount?: number; planCode?: string; effectiveDate?: string; prorate?: 'next_invoice' | 'invoice_now' | 'none'; preview?: boolean },
    token: string
  ) => api.post<BillingSubscriptionChange>(`/billing/subscriptions/${id}/change`, data, token),
  invoiceSubscription: (id: string, token: string) =>
    api.post<BillingInvoice>(`/billing/subscriptions/${id}/invoice`, {}, token),
  /** One page of invoices with filters (AUT-156). */
  listInvoices: (token: string, opts: InvoiceListFilters & { page?: number; limit?: number } = {}) =>
    api.get<BillingInvoicePage>(`/billing/invoices${invoiceQuery(opts)}`, token),
  /** The same filters, as CSV or Excel, made on the server (AUT-156). */
  exportInvoices: (token: string, opts: InvoiceListFilters, format: 'csv' | 'xlsx') =>
    downloadProtectedFile(`/billing/invoices/export${invoiceQuery({ ...opts, format })}`, token, `invoices.${format}`),
  receivablesAgeing: (token: string, opts: { asOf?: string; currency?: string } = {}) =>
    api.get<ReceivablesAgeing>(`/billing/reports/receivables-ageing${invoiceQuery(opts)}`, token),
  getInvoice: (id: string, token: string) => api.get<BillingInvoice>(`/billing/invoices/${id}`, token),
  createInvoice: (data: Record<string, unknown>, token: string) =>
    api.post<BillingInvoice>('/billing/invoices', data, token),
  updateInvoice: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<BillingInvoice>(`/billing/invoices/${id}`, data, token),
  deleteInvoice: (id: string, token: string) => api.delete(`/billing/invoices/${id}`, token),
  recordPayment: (id: string, data: BillingPaymentFields & { amount?: number; markPaid?: boolean }, token: string) =>
    api.post<BillingInvoice>(`/billing/invoices/${id}/pay`, data, token),
  /** The invoice PDF made on the server from the workspace template (AUT-155). */
  downloadInvoicePdf: (id: string, number: string, token: string) => downloadProtectedFile(`/billing/invoices/${id}/pdf?download=1`, token, `invoice-${number}.pdf`),
  downloadCreditNotePdf: (id: string, number: string, token: string) => downloadProtectedFile(`/billing/credit-notes/${id}/pdf?download=1`, token, `credit-note-${number}.pdf`),
  invoiceTemplate: (token: string) => api.get<{ template: InvoiceTemplate; saved: Partial<InvoiceTemplate> }>('/billing/settings/invoice-template', token),
  saveInvoiceTemplate: (data: Partial<InvoiceTemplate>, token: string) =>
    api.put<{ template: InvoiceTemplate; saved: Partial<InvoiceTemplate> }>('/billing/settings/invoice-template', data, token),
  /** Payment reminders to customers (AUT-154). */
  paymentReminders: (token: string) => api.get<PaymentReminderSettings>('/billing/settings/payment-reminders', token),
  savePaymentReminders: (data: { enabled?: boolean; sendHour?: number; steps?: PaymentReminderStep[] }, token: string) =>
    api.put<PaymentReminderSettings>('/billing/settings/payment-reminders', data, token),
  setInvoiceReminders: (id: string, data: { paused: boolean; reason?: string }, token: string) =>
    api.post<{ remindersPaused: BillingInvoice['remindersPaused']; remindersSent: NonNullable<BillingInvoice['remindersSent']> }>(`/billing/invoices/${id}/reminders`, data, token),
  /** Send reminder now (AUT-312): the reminder due, or the first one, kept on the invoice as sent by hand. */
  sendInvoiceReminder: (id: string, token: string, offsetDays?: number) =>
    api.post<{ remindersPaused: BillingInvoice['remindersPaused']; remindersSent: NonNullable<BillingInvoice['remindersSent']> }>(`/billing/invoices/${id}/reminders/send`, offsetDays === undefined ? {} : { offsetDays }, token),
  setAccountReminders: (accountId: string, data: { paused: boolean; reason?: string }, token: string) =>
    api.post<{ paymentRemindersPaused: { at: string; reason: string } | null }>(`/billing/accounts/${accountId}/reminders`, data, token),
  /** Payment register (AUT-150). */
  invoicePayments: (id: string, token: string) => api.get<BillingPayment[]>(`/billing/invoices/${id}/payments`, token),
  listPayments: (query: { accountId?: string; withCredit?: boolean }, token: string) => {
    const p = new URLSearchParams();
    if (query.accountId) p.set('accountId', query.accountId);
    if (query.withCredit) p.set('withCredit', 'true');
    const q = p.toString();
    return api.get<BillingPayment[]>(`/billing/payments${q ? `?${q}` : ''}`, token);
  },
  createPayment: (data: BillingPaymentFields & { accountId: string; amount: number; currency?: string; allocations: { invoiceId: string; amount: number }[] }, token: string) =>
    api.post<BillingPayment>('/billing/payments', data, token),
  applyPaymentCredit: (id: string, allocations: { invoiceId: string; amount: number }[], token: string) =>
    api.post<BillingPayment>(`/billing/payments/${id}/apply`, { allocations }, token),
  reversePayment: (id: string, data: { reason: string; date?: string }, token: string) =>
    api.post<BillingPayment>(`/billing/payments/${id}/reverse`, data, token),
  refundPayment: (id: string, data: { amount: number; reason: string; date?: string; reference?: string }, token: string) =>
    api.post<BillingPayment>(`/billing/payments/${id}/refund`, data, token),
  customerCredit: (accountId: string, token: string) =>
    api.get<{ currency: string; credit: number; payments: number }[]>(`/billing/accounts/${accountId}/credit`, token),
  paymentsStatus: (token: string) => api.get<{ enabled: boolean; provider: 'razorpay' | 'stripe' | null; mode?: 'test' | 'live' }>('/billing/payments/status', token),
  // AUT-249: the workspace's own payment account. Secrets are sent, never returned.
  paymentAccount: (token: string) => api.get<PaymentAccountInfo>('/billing/settings/payment-account', token),
  savePaymentAccount: (data: PaymentAccountInput, token: string) => api.put<PaymentAccountInfo>('/billing/settings/payment-account', data, token),
  testPaymentAccount: (token: string) => api.post<{ ok: boolean; provider: string; mode: string }>('/billing/settings/payment-account/test', {}, token),
  createPaymentLink: (id: string, email: string | undefined, token: string) =>
    api.post<{ provider: string; id: string; url: string; amount: number; currency: string; createdAt: string }>(
      `/billing/invoices/${id}/payment-link`,
      { email },
      token
    ),
  listTax: (token: string) => api.get<BillingTaxRule[]>('/billing/tax', token),
  createTax: (data: Record<string, unknown>, token: string) => api.post<BillingTaxRule>('/billing/tax', data, token),
  standardTaxes: (token: string) => api.get<StandardTaxOffer>('/billing/tax/standard', token),
  addStandardTaxes: (keys: string[], token: string) => api.post<{ added: string[]; skipped: string[] }>('/billing/tax/standard', { keys }, token),
  updateTax: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<BillingTaxRule>(`/billing/tax/${id}`, data, token),
  deleteTax: (id: string, token: string) => api.delete(`/billing/tax/${id}`, token),
  setDefaultTax: (taxRuleId: string | null, token: string) => api.put<BillingTaxRule[]>('/billing/tax/default', { taxRuleId }, token),
  timeToInvoice: (token: string) => api.get('/billing/time-to-invoice', token),
  createFromTime: (data: Record<string, unknown>, token: string) =>
    api.post<BillingInvoice>('/billing/time-to-invoice', data, token),
  /** Default hourly rate for time to invoice; null = none (AUT-42). Invoice numbering (AUT-148). */
  settings: (token: string) => api.get<BillingSettings>('/billing/settings', token),
  saveSettings: (data: { defaultHourlyRate: number | null }, token: string) =>
    api.put<BillingSettings>('/billing/settings', data, token),
  saveNumbering: (
    data: { invoiceNumberPrefix?: string; invoiceNumberPadding?: number; invoiceNumberYear?: BillingSettings['invoiceNumberYear'] },
    token: string
  ) => api.put<BillingSettings>('/billing/settings/numbering', data, token),
  /** Default payment terms and automatic subscription invoicing (AUT-151). */
  saveInvoicing: (
    data: { defaultPaymentTermsDays?: number; autoInvoice?: boolean; autoInvoiceMode?: BillingSettings['autoInvoiceMode']; renewalNoticeDays?: number },
    token: string
  ) => api.put<BillingSettings>('/billing/settings/invoicing', data, token),
};

export interface BillingSettings {
  defaultHourlyRate: number | null;
  invoiceNumberPrefix: string;
  invoiceNumberPadding: number;
  invoiceNumberYear: 'calendar' | 'financial' | 'none';
  /** What the first number of the current period looks like. */
  invoiceNumberExample: string;
  defaultTaxRuleId?: string | null;
  /** Days to pay when an invoice sets no due date or terms (AUT-151). */
  defaultPaymentTermsDays: number;
  /** Subscription invoices are made automatically when their billing date comes. */
  autoInvoice: boolean;
  /** draft: left for review ; send: emailed to the customer's portal contact when they can be sent. */
  autoInvoiceMode: 'draft' | 'send';
  /** The server has switched automatic invoicing off for everyone. */
  autoInvoiceBlockedByServer?: boolean;
  /** Days before a subscription renews or ends that the account owner is told; 0 = none (AUT-152). */
  renewalNoticeDays: number;
}

// ── Core (company, currencies, ROE) ─────────────────────────────────────────
export interface CoreCompanySettings {
  _id?: string;
  companyName: string;
  legalName?: string;
  logoUrl?: string;
  address?: string;
  city?: string;
  /** PIN, ZIP or postal code (AUT-260). */
  postalCode?: string;
  /** State or region, and its code (AUT-259). */
  state?: string;
  stateCode?: string;
  country?: string;
  countryCode?: string;
  taxId?: string;
  website?: string;
  baseCurrencyCode: string;
  timezone?: string;
  /** Hours in a working day, what "1d" means (AUT-244). Unset: from HR weekly hours. */
  hoursPerDay?: number | null;
  /** AUT-247: the company brand customers see in emails and the portal. */
  brandColor?: string | null;
  emailFooter?: string | null;
  supportEmail?: string | null;
  notes?: string;
}

export interface CoreCurrency {
  _id: string;
  code: string;
  name: string;
  symbol: string;
  decimalDigits: number;
  countries: string[];
  isActive: boolean;
  /** Withdrawn from ISO 4217 (AUT-257): kept for old records, not for new ones. */
  retired?: boolean;
}

export interface CoreCountry {
  _id: string;
  iso2: string;
  iso3?: string;
  name: string;
  /** Names people also use, e.g. UAE, USA, UK (AUT-258). */
  otherNames?: string[];
  region?: string;
  subregion?: string;
  currencyCode?: string;
  currencyCodes: string[];
  isActive: boolean;
}

/** A state, province, emirate or other region of a country (AUT-259). */
export interface CoreRegion {
  _id: string;
  countryCode: string;
  /** ISO 3166-2, e.g. IN-KL. */
  code: string;
  name: string;
  otherNames?: string[];
  type: string;
  gstStateCode?: string;
}

/** How a typed phone number reads (AUT-261). The number always saves; `warning` is a gentle note. */
export interface PhoneReading {
  e164: string | null;
  country: string | null;
  callingCode: string | null;
  nationalNumber: string | null;
  extension: string | null;
  valid: boolean;
  warning: string | null;
  /** The country used for a number typed without a country code (the record's, else the company's). */
  defaultCountry: string | null;
}

export interface CallingCode {
  iso2: string;
  name: string;
  callingCode: string;
}

/** A place a postal code covers (AUT-260), from the GeoNames file of a loaded country. */
export interface PostalSuggestion {
  code: string;
  place: string;
  district: string | null;
  region: string | null;
  regionCode: string | null;
}

export type PublicHolidayType = 'public' | 'bank' | 'optional' | 'observance';
export interface PublicHolidayRow { id: string; country: string; state: string; year: number; date: string; name: string; type: PublicHolidayType; substitute: boolean; origin: 'rules' | 'file' | 'manual' }
export interface PublicHolidayPlace { code: string; name: string; states: { code: string; name: string; years?: number[] }[]; years?: number[] }
export interface PublicHolidayPlaces { saved: PublicHolidayPlace[]; rules: PublicHolidayPlace[] }

export interface PostalCountries {
  canLoad: boolean;
  countries: Array<{ country: string; places: number; codes: number | null; loadedAt: string; loadedBy: string | null; licenceNotice: string | null }>;
}

export type UnconvertedPhones = Record<'lead' | 'contact' | 'employee' | 'candidate', number>;

/** What loading a standard list would do, or did (AUT-256). */
export interface ReferenceLoadResult {
  added: number;
  updated: number;
  retired: number;
  restored: number;
  unchanged: number;
  kept: number;
  total: number;
  examples: { added: string[]; updated: Array<{ key: string; fields: string[] }>; retired: string[]; restored: string[] };
}

export interface ReferenceJob {
  id: string;
  dataSetId: string;
  status: 'running' | 'done' | 'failed';
  done: number;
  total: number;
  result: ReferenceLoadResult | null;
  error: string | null;
}

export interface ReferenceDataSource {
  id: string;
  name: string;
  description: string;
  scope: 'server' | 'workspace';
  fileVersion: string;
  fileRows: number;
  takenOn: string;
  source: { name: string; url: string; version: string; licence: string; licenceUrl?: string };
  credit: string;
  notes: string | null;
  large: boolean;
}

export interface ReferenceDataSet extends ReferenceDataSource {
  rows: number;
  loaded: { version: string; at: string; by: string | null; rows: number } | null;
  updateAvailable: boolean;
  canLoad: boolean;
  job: ReferenceJob | null;
}

/** AUT-263: industry text on records, rules and territories that names no industry yet. */
export type UnmatchedIndustries = {
  records: Array<{ value: string; leads: number; accounts: number }>;
  rules: Array<{ where: 'territory' | 'assignment rule'; name: string; value: string }>;
};
export interface UnmatchedPlace {
  where: 'lead' | 'company' | 'territory' | 'assignment rule';
  field: 'country' | 'region';
  value: string;
  count?: number;
  name?: string;
}

export interface CoreExchangeRateRow {
  _id?: string;
  currencyCode: string;
  name?: string;
  symbol?: string;
  rateToUsd: number | null;
  rate?: number | null;
  baseCurrencyCode?: string;
  stale?: boolean;
  ageDays?: number | null;
  locked?: boolean;
  effectiveFrom: string | null;
  notes?: string;
  isImplied?: boolean;
}

/** AUT-195: date, number, week and language choices. */
export interface Regional { dateFormat: string; numberFormat: string; weekStart: number; language: string }
/** AUT-243: the rules behind the project health colours. */
export interface ProjectHealthRules { overdueSharePct: number; noProgressDays: number; lateMilestoneOffTrack: boolean; anyOverdueAtRisk: boolean }
export interface CustomerHealthRules { slaAtRiskHours: number; renewalWarnDays: number }
export const healthApi = {
  getSettings: (token: string) => api.get<{ projects: ProjectHealthRules; customers: CustomerHealthRules }>('/dashboard/health-settings', token),
  saveSettings: (data: { projects?: Record<string, unknown>; customers?: Record<string, unknown> }, token: string) =>
    api.put<{ projects: ProjectHealthRules; customers: CustomerHealthRules }>('/dashboard/health-settings', data, token),
  getProjectRules: (projectId: string, token: string) =>
    api.get<{ workspace: ProjectHealthRules; own: Partial<ProjectHealthRules>; effective: ProjectHealthRules }>(`/projects/${encodeURIComponent(projectId)}/health-rules`, token),
  saveProjectRules: (projectId: string, data: Record<string, unknown>, token: string) =>
    api.put<ProjectHealthRules>(`/projects/${encodeURIComponent(projectId)}/health-rules`, data, token),
};

/** AUT-242: one reminder's timing in this workspace. */
/** AUT-245: a workspace pick list as `/core/pick-lists` returns it. */
export type { PickList, PickOption } from './pickLists';

export interface ReminderSetting {
  key: string;
  module: string;
  label: string;
  description: string;
  enabled: boolean;
  canChange: boolean;
  params: Array<{ key: string; label: string; unit: string; default: number; min: number; max: number; value: number }>;
  days?: { label: string; default: number[]; min: number; max: number; value: number[] };
}

export interface RegionalSettings {
  workspace: Regional;
  mine: Partial<Regional>;
  effective: Regional;
  options: { dateFormats: string[]; numberFormats: string[]; languages: string[]; weekStarts: number[] };
}

/** AUT-195: a legal entity or branch that issues documents. */
export interface LegalEntityBank {
  _id?: string;
  label?: string;
  bankName?: string;
  accountName?: string;
  accountLast4?: string;
  accountNumberMasked?: string;
  /** Only when someone who manages the company asks for it. */
  accountNumber?: string;
  ifsc?: string;
  swift?: string;
  iban?: string;
  routingNumber?: string;
  currencyCode?: string;
  isDefault?: boolean;
}
export interface LegalEntity {
  _id: string;
  name: string;
  /** Tax IDs whose format looks wrong for the country (AUT-366). */
  taxWarnings?: Array<{ number: string; label: string; problem: string }>;
  legalName?: string;
  isDefault: boolean;
  archived?: boolean;
  address: { line1?: string; line2?: string; city?: string; state?: string; stateCode?: string; postalCode?: string; country?: string };
  taxRegistrations: Array<{ type: string; number: string; label?: string }>;
  bankAccounts: LegalEntityBank[];
  logoUrl?: string;
  defaultCurrencyCode?: string;
  email?: string;
  phone?: string;
  website?: string;
}
export type LegalEntityInput = Omit<LegalEntity, '_id' | 'bankAccounts'> & { bankAccounts: LegalEntityBank[] };

/** Daily rate sync for the workspace (AUT-194). The API key is never sent back, only whether one is saved. */
export interface ExchangeRateSyncSettings {
  autoSync: boolean;
  provider: 'open_er_api' | 'frankfurter' | 'exchangerate_api' | 'openexchangerates';
  hasApiKey: boolean;
  syncHour: number;
  lockedCodes: string[];
  staleAfterDays: number;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  providers: string[];
  baseCurrencyCode: string;
}

export interface CoreExchangeRateRecord {
  _id: string;
  currencyCode: string;
  name: string;
  symbol: string;
  countries: string[];
  /** AUT-194: units of `baseCurrencyCode` for one unit of the currency. */
  rate?: number | null;
  baseCurrencyCode?: string;
  rateToUsd?: number | null;
  effectiveFrom: string;
  notes?: string;
  updatedAt?: string;
}

export interface CoreExchangeRateList {
  items: CoreExchangeRateRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Someone in the current workspace, as the people pickers list them. */
export interface WorkspacePerson {
  _id: string;
  name: string;
  email: string;
}

/** A workspace setting that may still need setting up (AUT-97). */
export interface SetupItem {
  id: string;
  module: string;
  label: string;
  status: 'ok' | 'missing' | 'warning';
  message: string | null;
  link: string | null;
}

export const coreApi = {
  setupStatus: (token: string) => api.get<{ items: SetupItem[]; open: number }>('/core/setup-status', token),
  loadStandardCurrencies: (token: string) => api.post<{ added: number }>('/core/currencies/load-standard', {}, token),
  /** Active, enabled members of the current workspace; needs no user-admin permission (AUT-77). */
  people: (token: string) => api.get<WorkspacePerson[]>('/core/people', token),
  getCompany: (token: string) => api.get<CoreCompanySettings>('/core/company', token),
  updateCompany: (data: Partial<CoreCompanySettings>, token: string) =>
    api.patch<CoreCompanySettings>('/core/company', data, token),
  /** Decimal places of currencies added by hand (AUT-368). */
  currencyDigits: (token: string) => api.get<Record<string, number>>('/core/currency-digits', token),
  listCurrencies: (token: string, activeOnly = true) =>
    api.get<CoreCurrency[]>(`/core/currencies?activeOnly=${activeOnly ? 'true' : 'false'}`, token),
  listCountries: (token: string, activeOnly = true) =>
    api.get<CoreCountry[]>(`/core/countries?activeOnly=${activeOnly ? 'true' : 'false'}`, token),
  /** A country's states and regions, searched on the server (AUT-259). */
  listRegions: (token: string, country: string, q = '', limit = 50) =>
    api.get<CoreRegion[]>(`/core/regions?country=${encodeURIComponent(country)}&q=${encodeURIComponent(q)}&limit=${limit}`, token),
  /** Standard lists (AUT-256). */
  listReferenceData: (token: string) => api.get<ReferenceDataSet[]>('/core/reference-data', token),
  referenceCredits: (token: string) => api.get<ReferenceDataSource[]>('/core/reference-data/credits', token),
  /** Add an entry of the company's own to currencies, countries or regions, or rename one (AUT-361). */
  addListEntry: (id: string, entry: Record<string, unknown>, token: string) =>
    api.post<Record<string, unknown>>(`/core/reference-data/${encodeURIComponent(id)}/entries`, entry, token),
  renameListEntry: (id: string, key: string, change: { name?: string; symbol?: string }, token: string) =>
    api.patch<Record<string, unknown>>(`/core/reference-data/${encodeURIComponent(id)}/entries/${encodeURIComponent(key)}`, change, token),
  previewReferenceData: (id: string, token: string) => api.get<ReferenceLoadResult>(`/core/reference-data/${encodeURIComponent(id)}/preview`, token),
  loadReferenceData: (id: string, token: string) => api.post<ReferenceJob>(`/core/reference-data/${encodeURIComponent(id)}/load`, {}, token),
  referenceJob: (jobId: string, token: string) => api.get<ReferenceJob>(`/core/reference-data/jobs/${encodeURIComponent(jobId)}`, token),
  unmatchedPlaces: (token: string) => api.get<UnmatchedPlace[]>('/core/reference-data/unmatched-places', token),
  /** Industry text that names no industry (AUT-263), and joining it to one. */
  unmatchedIndustries: (token: string) => api.get<UnmatchedIndustries>('/core/reference-data/unmatched-industries', token),
  joinIndustry: (text: string, key: string, token: string) =>
    api.post<{ joined: { leads: number; accounts: number; rules: number }; unmatched: UnmatchedIndustries }>('/core/reference-data/join-industry', { text, key }, token),
  /** Postal codes (AUT-260): places a code covers in a loaded country, and loading a country from a GeoNames file. */
  lookupPostalCode: (token: string, country: string, code: string) =>
    api.get<{ loaded: boolean; places: PostalSuggestion[] }>(`/core/postal-codes?country=${encodeURIComponent(country)}&code=${encodeURIComponent(code)}`, token),
  postalCountries: (token: string) => api.get<PostalCountries>('/core/reference-data/postal-codes', token),
  /** Skills (AUT-264): add ESCO or O*NET skills from the downloaded file (platform administrators). */
  loadSkillFile: (token: string, file: File, version: string) =>
    sendForm<{ source: 'esco' | 'onet'; rows: number; added: number; joined: number }>('POST', '/core/reference-data/skills-file', { version }, file, token),
  /** HSN and SAC codes (AUT-266) from the GST portal's Excel file (platform administrators). */
  ifscStatus: (token: string) => api.get<IfscStatus>('/core/reference-data/ifsc', token),
  hsnSacStatus: (token: string) => api.get<{ codes: number; loadedAt: string | null; fileName: string | null; version: string | null }>('/core/reference-data/hsn-sac', token),
  loadHsnSac: (token: string, file: File, version: string) =>
    sendForm<{ rows: number; added: number; updated: number; services: number }>('POST', '/core/reference-data/hsn-sac', { version }, file, token),
  loadIfsc: (token: string, file: File, version: string) =>
    sendForm<{ rows: number; retired: number }>('POST', '/core/reference-data/ifsc', { version }, file, token),
  /** Public holidays kept as data by a platform administrator (AUT-417). */
  publicHolidayPlaces: (token: string) => api.get<PublicHolidayPlaces>('/core/reference-data/public-holidays/places', token),
  listPublicHolidays: (token: string, q: { country: string; state?: string; year: number }) =>
    api.get<PublicHolidayRow[]>(`/core/reference-data/public-holidays?${new URLSearchParams({ country: q.country, state: q.state ?? '', year: String(q.year) })}`, token),
  addPublicHoliday: (token: string, body: { country: string; state?: string; date: string; name: string; type: PublicHolidayType }) =>
    api.post<{ id: string }>('/core/reference-data/public-holidays', body, token),
  updatePublicHoliday: (token: string, id: string, body: Partial<{ date: string; name: string; type: PublicHolidayType }>) =>
    api.patch<{ id: string }>(`/core/reference-data/public-holidays/${encodeURIComponent(id)}`, body, token),
  deletePublicHoliday: (token: string, id: string) => api.delete<{ deleted: boolean }>(`/core/reference-data/public-holidays/${encodeURIComponent(id)}`, token),
  fillPublicHolidaysFromRules: (token: string, body: { country: string; state?: string; year: number }) =>
    api.post<{ added: number; kept: number }>('/core/reference-data/public-holidays/fill-from-rules', body, token),
  uploadPublicHolidays: (token: string, file: File, country: string, state?: string) =>
    sendForm<{ added: number; updated: number; errors: { line: number; message: string }[] }>('POST', '/core/reference-data/public-holidays/upload', { country, state }, file, token),
  loadPostalCodes: (token: string, file: File, country?: string) =>
    sendForm<{ country: string; places: number; codes: number; licenceNotice: string | null }>('POST', '/core/reference-data/postal-codes', { country }, file, token),
  /** Phone numbers (AUT-261): calling codes for the phone field, and how a typed number reads. */
  phoneCodes: (token: string) => api.get<CallingCode[]>('/core/phone/codes', token),
  checkPhone: (token: string, number: string, country?: string) =>
    api.get<PhoneReading>(`/core/phone/check?number=${encodeURIComponent(number)}&country=${encodeURIComponent(country ?? '')}`, token),
  unconvertedPhones: (token: string) => api.get<UnconvertedPhones>('/core/reference-data/unconverted-phones', token),
  convertPhones: (token: string) => api.post<{ converted: Record<keyof UnconvertedPhones, { converted: number; left: number }>; unconverted: UnconvertedPhones }>('/core/reference-data/convert-phones', {}, token),
  matchPlaces: (token: string) => api.post<{ matched: { leads: number; companies: number }; unmatched: UnmatchedPlace[] }>('/core/reference-data/match-places', {}, token),
  setCurrencyActive: (code: string, isActive: boolean, token: string) =>
    api.patch<CoreCurrency>(`/core/currencies/${encodeURIComponent(code)}`, { isActive }, token),
  listExchangeRates: (token: string, opts?: {
    from?: string;
    to?: string;
    code?: string;
    name?: string;
    country?: string;
    page?: number;
    limit?: number;
  }) => {
    const p = new URLSearchParams();
    if (opts?.from) p.set('from', opts.from);
    if (opts?.to) p.set('to', opts.to);
    if (opts?.code) p.set('code', opts.code);
    if (opts?.name) p.set('name', opts.name);
    if (opts?.country) p.set('country', opts.country);
    if (opts?.page != null) p.set('page', String(opts.page));
    if (opts?.limit != null) p.set('limit', String(opts.limit));
    const q = p.toString();
    return api.get<CoreExchangeRateList>(`/core/exchange-rates${q ? `?${q}` : ''}`, token);
  },
  setExchangeRate: (
    code: string,
    data: { rate?: number; rateToUsd?: number; effectiveFrom?: string; notes?: string },
    token: string
  ) => api.put(`/core/exchange-rates/${encodeURIComponent(code)}`, data, token),
  getRegional: (token: string) => api.get<RegionalSettings>('/core/regional', token),
  /** AUT-240: what new records start from, such as the base currency. Any signed-in member may read it. */
  getDefaults: (token: string) => api.get<WorkspaceDefaults>('/core/defaults', token),
  /** AUT-245: the workspace's pick lists (lead sources, activity types…). Any signed-in member may read them. */
  listPickLists: (token: string) => api.get<import('./pickLists').PickList[]>('/core/pick-lists', token),
  savePickList: (key: string, options: Array<{ key?: string; label: string; active: boolean }>, token: string) =>
    api.put<import('./pickLists').PickOption[]>(`/core/pick-lists/${encodeURIComponent(key)}`, { options }, token),
  mergePickOption: (key: string, from: string, into: string, token: string) =>
    api.post<import('./pickLists').PickOption[]>(`/core/pick-lists/${encodeURIComponent(key)}/merge`, { from, into }, token),
  /** AUT-242: when each reminder is sent in this workspace. */
  getReminders: (token: string) => api.get<ReminderSetting[]>('/core/reminders', token),
  saveReminders: (data: { reminders: Array<{ key: string; enabled?: boolean; params?: Record<string, number>; days?: number[] }> }, token: string) =>
    api.put<ReminderSetting[]>('/core/reminders', data, token),
  setWorkspaceRegional: (data: Partial<Regional>, token: string) => api.put<RegionalSettings>('/core/regional', data, token),
  setMyRegional: (data: Partial<Record<keyof Regional, string | number | null>>, token: string) => api.put<RegionalSettings>('/core/regional/me', data, token),
  listEntities: (token: string, opts?: { reveal?: boolean; archived?: boolean }) =>
    api.get<LegalEntity[]>(`/core/entities?reveal=${opts?.reveal ? 'true' : 'false'}&archived=${opts?.archived ? 'true' : 'false'}`, token),
  createEntity: (data: Partial<LegalEntityInput>, token: string) => api.post<LegalEntity>('/core/entities', data, token),
  updateEntity: (id: string, data: Partial<LegalEntityInput> & { archived?: boolean }, token: string) => api.patch<LegalEntity>(`/core/entities/${encodeURIComponent(id)}`, data, token),
  getExchangeRateSettings: (token: string) => api.get<ExchangeRateSyncSettings>('/core/exchange-rates/settings', token),
  updateExchangeRateSettings: (data: Partial<Omit<ExchangeRateSyncSettings, 'hasApiKey' | 'providers' | 'baseCurrencyCode' | 'lastSyncAt' | 'lastSyncError'>> & { apiKey?: string }, token: string) =>
    api.put<ExchangeRateSyncSettings>('/core/exchange-rates/settings', data, token),
  deleteExchangeRate: (id: string, token: string) =>
    api.delete(`/core/exchange-rates/record/${encodeURIComponent(id)}`, token),
  syncExchangeRates: (token: string, data?: { effectiveFrom?: string }) =>
    api.post<{
      ok: boolean;
      source: string;
      provider?: string;
      effectiveFrom: string;
      timeLastUpdateUtc?: string;
      upserted: number;
      skipped: number;
    }>('/core/exchange-rates/sync', data ?? {}, token),
  getExchangeRateHistory: (code: string, token: string) =>
    api.get(`/core/exchange-rates/${encodeURIComponent(code)}/history`, token),
  getModules: (token: string) => api.get<Record<string, boolean>>('/core/modules', token),
  updateModules: (data: Record<string, boolean>, token: string) =>
    api.patch<Record<string, boolean>>('/core/modules', data, token),
};

// ── HRMS ────────────────────────────────────────────────────────────────────
export interface HrmsEmployee {
  /** Kept for its history instead of deleted; hidden from lists until restored. */
  archivedAt?: string | null;
  _id: string;
  employeeCode: string;
  name: string;
  email?: string;
  phone?: string;
  department?: string;
  designation?: string;
  employmentType: string;
  status: string;
  joinedDate: string;
  exitDate?: string;
  /** Why they left, when recorded (e.g. probation not confirmed). */
  exitReason?: string;
  /** Last day of probation (AUT-61). */
  probationEndDate?: string | null;
  /** Sent with a pay edit (AUT-62): why, and from which day; kept in the salary history. */
  payChangeReason?: string;
  payEffectiveDate?: string;
  probationExtensions?: ProbationExtension[];
  /** When the leaver's sign-in was closed. */
  accessClosedAt?: string | null;
  userId?: string;
  managerId?: string;
  /** Seniority from the HR settings list. */
  level?: string | null;
  mentorId?: string | null;
  location?: string;
  annualCtc?: number;
  /** Optional explicit cost per hour; otherwise derived from CTC and HR settings. */
  hourlyCostRate?: number | null;
  currency: string;
  leaveBalanceDays: number;
  notes?: string;
}

export type HrmsOpenWork = Record<
  'leads' | 'deals' | 'followUps' | 'tasks' | 'tickets' | 'timesheets' | 'reviews' | 'checklists' | 'reports' | 'leaveApprover'
  | 'projectsLed' | 'approvalSeats' | 'docSpaces' | 'licences' | 'assets',
  number
> & {
  /** The company assets they still hold, and the licences with a seat for them (AUT-100). */
  assetList: Array<{ _id: string; name: string; assetTag: string; category: string }>;
  licenceList: Array<{ _id: string; name: string }>;
};

export interface HrmsLeaveRequest {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode: string; department?: string };
  type: string;
  /** Configured leave type, populated in lists. */
  leaveTypeId?: string | { _id: string; name: string; color?: string; paid?: boolean } | null;
  halfDay?: boolean;
  status: string;
  startDate: string;
  endDate: string;
  days: number;
  reason?: string;
}

/** A comp-off claim for a weekend or holiday worked (AUT-55). Approved claims hold `remaining` days until `expiresOn`. */
export interface HrmsCompOffClaim {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string };
  workDate: string;
  dayLabel?: string;
  days: number;
  reason?: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  remaining: number;
  expiresOn?: string | null;
  decidedBy?: string | { _id: string; name: string } | null;
  decidedAt?: string;
  createdAt: string;
  /** Approved, but its days are past their expiry. */
  expired?: boolean;
  expiredDays?: number;
}

export const compOffApi = {
  list: (token: string, params?: { status?: string; employeeId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsCompOffClaim[]>(`/hrms/comp-off${q}`, token);
  },
  claim: (data: { employeeId: string; workDate: string; halfDay?: boolean; reason?: string }, token: string) => api.post<HrmsCompOffClaim>('/hrms/comp-off', data, token),
  decide: (id: string, status: 'approved' | 'rejected' | 'cancelled', token: string) => api.patch<HrmsCompOffClaim>(`/hrms/comp-off/${id}/decision`, { status }, token),
  mine: (token: string) => api.get<HrmsCompOffClaim[]>('/me/hr/comp-off', token),
  claimMine: (data: { workDate: string; halfDay?: boolean; reason?: string }, token: string) => api.post<HrmsCompOffClaim>('/me/hr/comp-off', data, token),
  cancelMine: (id: string, token: string) => api.post<HrmsCompOffClaim>(`/me/hr/comp-off/${id}/cancel`, {}, token),
  decideForTeam: (id: string, status: 'approved' | 'rejected', token: string) => api.patch<{ status: string }>(`/me/hr/team/comp-off/${id}/decision`, { status }, token),
};

/** Work shifts and the roster (AUT-56). */
export interface HrmsShift {
  _id: string;
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes: number;
  crossesMidnight: boolean;
  workingDays: number[];
  color?: string;
  active: boolean;
  /** Paid minutes: end − start − break. */
  minutes: number;
  assignments?: number;
}
export type HrmsShiftInput = Pick<HrmsShift, 'name' | 'startTime' | 'endTime' | 'breakMinutes' | 'workingDays'> & { color?: string };
export interface HrmsShiftAssignment {
  _id: string;
  shiftId: Pick<HrmsShift, '_id' | 'name' | 'startTime' | 'endTime' | 'color' | 'active' | 'workingDays'> | string;
  employeeId?: { _id: string; name: string; employeeCode?: string; department?: string } | string | null;
  teamId?: { _id: string; name: string } | string | null;
  startDate: string;
  endDate?: string | null;
  note?: string;
}
export interface HrmsRosterCell {
  date: string;
  shiftId: string | null;
  source: 'person' | 'team' | 'company';
  assignmentId: string | null;
  off: boolean;
  holiday?: string;
  leave?: { type: string; halfDay: boolean };
}
export interface HrmsRoster {
  dates: string[];
  shifts: HrmsShift[];
  weekendDays: number[];
  rows: Array<{ employeeId: string; employee: { _id: string; name: string; employeeCode?: string; department?: string; designation?: string }; cells: HrmsRosterCell[] }>;
}
export interface HrmsMyShifts {
  dates: string[];
  cells: HrmsRosterCell[];
  shifts: HrmsShift[];
  weekendDays: number[];
}
export interface HrmsShiftTeam {
  _id: string;
  name: string;
  color?: string;
  members: number;
}

const shiftQs = (params?: Record<string, string | number | undefined>) => {
  const entries = Object.entries(params ?? {}).filter(([, v]) => v !== undefined && v !== '') as [string, string][];
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : '';
};

export const shiftApi = {
  list: (token: string, includeInactive = false) => api.get<HrmsShift[]>(`/hrms/shifts${includeInactive ? '?includeInactive=true' : ''}`, token),
  create: (data: HrmsShiftInput, token: string) => api.post<HrmsShift>('/hrms/shifts', data, token),
  update: (id: string, data: Partial<HrmsShiftInput> & { active?: boolean }, token: string) => api.patch<HrmsShift>(`/hrms/shifts/${id}`, data, token),
  remove: (id: string, token: string) => api.delete<{ retired: boolean; deleted: boolean }>(`/hrms/shifts/${id}`, token),
  assignments: (token: string, params?: { employeeId?: string; teamId?: string; shiftId?: string; from?: string; to?: string }) =>
    api.get<HrmsShiftAssignment[]>(`/hrms/shift-assignments${shiftQs(params)}`, token),
  assign: (data: { shiftId: string; employeeId?: string; teamId?: string; startDate: string; endDate?: string | null; note?: string }, token: string) =>
    api.post<HrmsShiftAssignment>('/hrms/shift-assignments', data, token),
  updateAssignment: (id: string, data: { shiftId?: string; startDate?: string; endDate?: string | null; note?: string }, token: string) =>
    api.patch<HrmsShiftAssignment>(`/hrms/shift-assignments/${id}`, data, token),
  removeAssignment: (id: string, token: string) => api.delete(`/hrms/shift-assignments/${id}`, token),
  teams: (token: string) => api.get<HrmsShiftTeam[]>('/hrms/shift-teams', token),
  roster: (token: string, params: { from?: string; days?: number; teamId?: string; department?: string; search?: string }) =>
    api.get<HrmsRoster>(`/hrms/roster${shiftQs(params)}`, token),
  mine: (token: string, params?: { from?: string; days?: number }) => api.get<HrmsMyShifts>(`/me/hr/shifts${shiftQs(params)}`, token),
};

export interface HrmsAttendance {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode: string };
  date: string;
  status: string;
  hoursWorked: number;
  /** Approved overtime that day (AUT-57). */
  overtimeMinutes?: number;
  /** From clock punches (AUT-58). */
  firstIn?: string | null;
  lastOut?: string | null;
  workedMinutes?: number | null;
  punchCount?: number;
  punchFlags?: Array<'late' | 'early' | 'missing_out' | 'missing_in'>;
  lateMinutes?: number;
  earlyMinutes?: number;
  note?: string;
}

/** Clock punches (AUT-58). */
export type PunchFlag = 'late' | 'early' | 'missing_out' | 'missing_in';
export interface HrmsPunch {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string };
  at: string;
  day: string;
  /** Wall-clock time in the workspace's zone, e.g. "09:05" or "02:10 (+1)". */
  time: string;
  kind: 'in' | 'out' | 'auto';
  source: 'self' | 'device' | 'hr';
  location?: { lat: number; lng: number; accuracy?: number } | null;
  reason?: string;
  corrections?: Array<{ at: string; kind: string; changedAt: string; changedBy?: { name?: string } | string; reason: string }>;
  voidedAt?: string | null;
  voidReason?: string;
}
export interface MyClock {
  day: string;
  timeZone: string;
  clockedIn: boolean;
  since: string | null;
  workedMinutes: number;
  punches: HrmsPunch[];
}
export interface PunchException extends HrmsAttendance {
  firstInText: string | null;
  lastOutText: string | null;
}
export interface PunchImportSummary {
  rows: number;
  readable: number;
  matched: number;
  toImport: number;
  alreadyImported: number;
  unmatchedCount: number;
  invalidCount: number;
  unmatched: Array<{ row: number; code?: string; reason: string }>;
  invalid: Array<{ row: number; code?: string; value?: string; reason: string }>;
  employees: Array<{ employeeId: string; name: string; code: string; punches: number }>;
  from: string | null;
  to: string | null;
  timeZone: string;
  created?: number;
  importId?: string;
}
export type DateOrder = 'DMY' | 'MDY' | 'YMD';

/** Employee CSV import (AUT-102). */
export interface EmployeeImportPreview {
  total: number;
  ready: number;
  exists: number;
  errors: number;
  invites: number;
  ignoredColumns: string[];
  newDepartments: string[];
  rows: Array<{
    row: number;
    status: 'ready' | 'exists' | 'error';
    name: string;
    email: string;
    employeeCode: string;
    department: string;
    designation: string;
    joinedDate: string;
    manager: string;
    annualCtc: number | null;
    currency: string;
    teams: string[];
    account: 'none' | 'invite' | 'join' | 'link';
    accountRole: string;
    problems: string[];
  }>;
}
export interface EmployeeImportProblem { row: number; name: string; reason: string; created: boolean }
export interface EmployeeImportResult { importId: string; rows: number; created: number; skipped: number; failed: number; problems: EmployeeImportProblem[] }
export interface EmployeeImportRecord {
  _id: string;
  fileName: string;
  status: 'running' | 'done' | 'failed';
  rows: number;
  created: number;
  skipped: number;
  failed: number;
  problems: EmployeeImportProblem[];
  importedBy?: { name?: string };
  createdAt: string;
}
export const employeeImportApi = {
  preview: (csv: string, dateOrder: DateOrder, token: string) => api.post<EmployeeImportPreview>('/hrms/employees/import/preview', { csv, dateOrder }, token),
  import: (csv: string, dateOrder: DateOrder, fileName: string, token: string) => api.post<EmployeeImportResult>('/hrms/employees/import', { csv, dateOrder, fileName }, token),
  history: (token: string) => api.get<EmployeeImportRecord[]>('/hrms/employees/imports', token),
};

export const punchApi = {
  myClock: (token: string) => api.get<MyClock>('/me/hr/clock', token),
  clock: (action: 'in' | 'out', location: { lat: number; lng: number; accuracy?: number } | null, token: string) => api.post<MyClock>('/me/hr/clock', { action, location }, token),
  list: (token: string, params: { employeeId?: string; from?: string; to?: string; includeVoided?: string }) =>
    api.get<HrmsPunch[]>(`/hrms/punches?${new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString()}`, token),
  exceptions: (token: string, params: { from?: string; to?: string; flag?: string }) =>
    api.get<PunchException[]>(`/hrms/punches/exceptions?${new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString()}`, token),
  preview: (csv: string, dateOrder: DateOrder, token: string) => api.post<PunchImportSummary>('/hrms/punches/import/preview', { csv, dateOrder }, token),
  import: (csv: string, dateOrder: DateOrder, fileName: string, token: string) => api.post<PunchImportSummary>('/hrms/punches/import', { csv, dateOrder, fileName }, token),
  imports: (token: string) => api.get<Array<{ _id: string; fileName: string; rows: number; created: number; duplicates: number; unmatched: number; invalid: number; importedBy?: { name?: string }; createdAt: string }>>('/hrms/punches/imports', token),
  add: (data: { employeeId: string; at: string; kind: 'in' | 'out' | 'auto'; reason: string }, token: string) => api.post<HrmsPunch>('/hrms/punches', data, token),
  correct: (id: string, data: { at?: string; kind?: 'in' | 'out' | 'auto'; reason: string }, token: string) => api.patch<HrmsPunch>(`/hrms/punches/${id}`, data, token),
  void: (id: string, reason: string, token: string) => api.post<HrmsPunch>(`/hrms/punches/${id}/void`, { reason }, token),
};

/** Overtime (AUT-57). */
export interface HrmsOvertime {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string };
  workDate: string;
  dayKind: 'working' | 'off' | 'holiday';
  dayLabel?: string;
  minutes: number;
  reason: string;
  compensation: 'pay' | 'comp_off';
  compOffDays?: number;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'paid';
  rate?: number;
  amount?: number;
  currency?: string;
  payrollRunId?: { _id: string; period: string; status: string } | string | null;
  decidedBy?: { name?: string } | string;
  createdAt?: string;
}
export type OvertimeDraft = { employeeId?: string; workDate: string; minutes: number; reason: string; compensation: 'pay' | 'comp_off' };
export interface MyOvertime {
  claims: HrmsOvertime[];
  settings: Pick<OvertimeSettings, 'maxMinutesPerDay' | 'allowCompOff' | 'rate' | 'offDayRate'>;
}

export const overtimeApi = {
  list: (token: string, params?: { status?: string; employeeId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsOvertime[]>(`/hrms/overtime${q}`, token);
  },
  record: (data: OvertimeDraft, token: string) => api.post<HrmsOvertime>('/hrms/overtime', data, token),
  decide: (id: string, status: 'approved' | 'rejected' | 'cancelled', token: string) => api.patch<HrmsOvertime>(`/hrms/overtime/${id}/decision`, { status }, token),
  mine: (token: string) => api.get<MyOvertime>('/me/hr/overtime', token),
  recordMine: (data: OvertimeDraft, token: string) => api.post<HrmsOvertime>('/me/hr/overtime', data, token),
  cancelMine: (id: string, token: string) => api.post<HrmsOvertime>(`/me/hr/overtime/${id}/cancel`, {}, token),
  decideForTeam: (id: string, status: 'approved' | 'rejected', token: string) => api.patch<{ status: string }>(`/me/hr/team/overtime/${id}/decision`, { status }, token),
};

// ── Salary advances and employee loans (AUT-187) ─────────────────────────────
export type LoanStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'active' | 'closed';
export interface LoanPolicy {
  enabled: boolean;
  maxInstalments: number;
  afterProbationOnly: boolean;
  interestRate: number;
  limits: Array<{ level: string; maxMonthsOfPay: number }>;
}
export interface HrmsLoan {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string; level?: string };
  number: string;
  kind: 'advance' | 'loan';
  amount: number;
  currency: string;
  reason: string;
  instalments: number;
  interestRate: number;
  interest: number;
  totalRepayable: number;
  instalmentAmount: number;
  balance: number;
  status: LoanStatus;
  requestedBy?: string | { _id: string; name: string };
  decidedBy?: string | { _id: string; name: string };
  decidedAt?: string;
  decisionNote?: string;
  payout?: { method: 'bank_transfer' | 'cash' | 'cheque' | 'other'; reference?: string; paidOn: string } | null;
  startPeriod?: string;
  recoveryPaused: boolean;
  recoveries: Array<{ period: string; amount: number; interest: number; status: 'held' | 'recovered'; at: string }>;
  changes: Array<{ at: string; what: string; reason: string }>;
  createdAt: string;
}
export interface MyLoans {
  loans: HrmsLoan[];
  policy: { enabled: boolean; maxInstalments: number; interestRate: number; monthsOfPay: number; limit: number; available: number; currency: string; onProbation: boolean };
}
export type LoanRequestDraft = { employeeId?: string; kind: 'advance' | 'loan'; amount: number; instalments: number; reason: string };

export const loansApi = {
  list: (token: string, params?: { status?: string; employeeId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsLoan[]>(`/hrms/loans${q}`, token);
  },
  request: (data: LoanRequestDraft, token: string) => api.post<HrmsLoan>('/hrms/loans', data, token),
  decide: (id: string, body: { status: 'approved' | 'rejected' | 'cancelled'; instalments?: number; interestRate?: number; note?: string }, token: string) =>
    api.post<HrmsLoan>(`/hrms/loans/${id}/decision`, body, token),
  payout: (id: string, body: { method: string; reference?: string; paidOn?: string; startPeriod?: string }, token: string) => api.post<HrmsLoan>(`/hrms/loans/${id}/payout`, body, token),
  recovery: (id: string, body: { paused?: boolean; instalmentAmount?: number; startPeriod?: string; reason: string }, token: string) =>
    api.post<HrmsLoan>(`/hrms/loans/${id}/recovery`, body, token),
  mine: (token: string) => api.get<MyLoans>('/me/hr/loans', token),
  requestMine: (data: LoanRequestDraft, token: string) => api.post<HrmsLoan>('/me/hr/loans', data, token),
  cancelMine: (id: string, token: string) => api.post<HrmsLoan>(`/me/hr/loans/${id}/cancel`, {}, token),
};

// ── Full and final settlement (AUT-182) ──────────────────────────────────────
export type SettlementStatus = 'draft' | 'approved' | 'paid' | 'cancelled';
export interface SettlementLine { key: string; name: string; amount: number; kind: 'earning' | 'deduction'; source: string; sourceId?: string | null; waived?: boolean; waiveReason?: string }
export interface HrmsSettlement {
  _id: string;
  number: string;
  status: SettlementStatus;
  employeeId: { _id: string; name: string; employeeCode?: string; department?: string; designation?: string; joinedDate?: string; exitDate?: string } | string;
  lastWorkingDay: string;
  currency: string;
  lines: SettlementLine[];
  notes: Array<{ name: string; amount: number; detail: string }>;
  manualLines: Array<{ name: string; amount: number; kind: 'earning' | 'deduction' }>;
  waivers: Array<{ key: string; reason: string }>;
  totals: { earnings: number; deductions: number; net: number };
  preparedBy?: { _id: string; name: string } | string;
  preparedAt?: string;
  approvedBy?: { _id: string; name: string } | string;
  approvedAt?: string;
  payment?: { method: string; reference?: string; paidOn?: string } | null;
  cancelReason?: string;
}
export interface SettlementRules {
  encashment: { basis: 'basic' | 'gross'; divisor: number };
  gratuity: { enabled: boolean; minYears: number; daysPerYear: number; basis: 'basic' | 'gross'; divisor: number; roundUpMonths: number; cap: number | null };
}
export interface SettlementList {
  settlements: HrmsSettlement[];
  leavers: Array<{ _id: string; name: string; employeeCode?: string; department?: string; exitDate: string; exitReason?: string }>;
}
export const settlementsApi = {
  list: (token: string, status?: string) => api.get<SettlementList>(`/hrms/settlements${status ? `?status=${encodeURIComponent(status)}` : ''}`, token),
  rules: (token: string) => api.get<SettlementRules>('/hrms/settlements/rules', token),
  saveRules: (body: Partial<SettlementRules>, token: string) => api.put<SettlementRules>('/hrms/settlements/rules', body, token),
  prepare: (employeeId: string, token: string) => api.post<HrmsSettlement>(`/hrms/employees/${employeeId}/settlement`, {}, token),
  get: (id: string, token: string) => api.get<HrmsSettlement>(`/hrms/settlements/${id}`, token),
  edit: (id: string, body: { manualLines?: HrmsSettlement['manualLines']; waivers?: HrmsSettlement['waivers'] }, token: string) => api.patch<HrmsSettlement>(`/hrms/settlements/${id}`, body, token),
  approve: (id: string, token: string) => api.post<HrmsSettlement>(`/hrms/settlements/${id}/approve`, {}, token),
  pay: (id: string, body: { method: string; reference?: string; paidOn?: string }, token: string) => api.post<HrmsSettlement>(`/hrms/settlements/${id}/paid`, body, token),
  cancel: (id: string, reason: string, token: string) => api.post<HrmsSettlement>(`/hrms/settlements/${id}/cancel`, { reason }, token),
  letter: (id: string, token: string) => api.get<{ html: string }>(`/hrms/settlements/${id}/letter`, token),
  mine: (token: string) => api.get<HrmsSettlement | null>('/me/hr/settlement', token),
  myLetter: (token: string) => api.get<{ html: string }>('/me/hr/settlement/letter', token),
};

export const hrmsApi = {
  dashboard: (token: string) => api.get('/hrms/dashboard', token),
  listEmployees: (token: string, params?: { status?: string; department?: string; search?: string; archived?: 'only' | 'all' }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsEmployee[]>(`/hrms/employees${q}`, token);
  },
  createEmployee: (data: Record<string, unknown>, token: string) => api.post<HrmsEmployee>('/hrms/employees', data, token),
  updateEmployee: (id: string, data: Record<string, unknown>, token: string) => api.patch<HrmsEmployee>(`/hrms/employees/${id}`, data, token),
  openWork: (id: string, token: string) => api.get<HrmsOpenWork>(`/hrms/employees/${id}/open-work`, token),
  reassignWork: (id: string, body: { toUserId: string; kinds: string[] }, token: string) =>
    api.post<{ moved: Partial<Record<string, number>>; remaining: HrmsOpenWork }>(`/hrms/employees/${id}/reassign`, body, token),
  /** Company assets back in stock and licence seats freed (AUT-100). */
  returnItems: (id: string, body: { assetIds?: string[]; licenceIds?: string[] }, token: string) =>
    api.post<{ returned: { assets: number; licences: number }; remaining: HrmsOpenWork }>(`/hrms/employees/${id}/return-items`, body, token),
  /** Deletes a record with no history; one with history is archived instead (AUT-38). */
  deleteEmployee: (id: string, token: string) => api.delete<{ deleted: boolean; archived: boolean; history?: string[] }>(`/hrms/employees/${id}`, token),
  restoreEmployee: (id: string, token: string) => api.post<{ restored: boolean }>(`/hrms/employees/${id}/restore`, {}, token),
  listLeave: (token: string, params?: { status?: string; employeeId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsLeaveRequest[]>(`/hrms/leave${q}`, token);
  },
  // A month whose payroll is closed asks for a reason and sends again (AUT-179).
  createLeave: (data: Record<string, unknown>, token: string) =>
    withClosedPayrollYes((payrollClosed) => api.post<HrmsLeaveRequest>('/hrms/leave', { ...data, ...(payrollClosed ? { payrollClosed } : {}) }, token)),
  decideLeave: (id: string, status: string, token: string) =>
    withClosedPayrollYes((payrollClosed) => api.patch<HrmsLeaveRequest>(`/hrms/leave/${id}/decision`, { status, ...(payrollClosed ? { payrollClosed } : {}) }, token)),
  listAttendance: (token: string, params?: { from?: string; to?: string; employeeId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<HrmsAttendance[]>(`/hrms/attendance${q}`, token);
  },
  markAttendance: (data: Record<string, unknown>, token: string) =>
    withClosedPayrollYes((payrollClosed) => api.post<HrmsAttendance>('/hrms/attendance', { ...data, ...(payrollClosed ? { payrollClosed } : {}) }, token)),
  markAttendanceBulk: (data: { employeeIds: string[]; date: string; status: string }, token: string) =>
    withClosedPayrollYes((payrollClosed) =>
      api.post<{ marked: number; created: number; updated: number; adjustments?: number }>('/hrms/attendance/bulk', { ...data, ...(payrollClosed ? { payrollClosed } : {}) }, token)
    ),
  /** Recoveries and arrears waiting for, or paid by, a payroll run (AUT-179). */
  payrollAdjustments: (token: string, status?: 'pending' | 'applied') =>
    api.get<ClosedPeriodAdjustment[]>(`/hrms/payroll/adjustments${status ? `?status=${status}` : ''}`, token),
  payroll: (token: string) => api.get('/hrms/payroll', token),
  payrollSettings: (token: string) => api.get<PayrollSettings>('/hrms/payroll/settings', token),
  updatePayrollSettings: (body: Partial<PayrollSettings>, token: string) => api.put<PayrollSettings>('/hrms/payroll/settings', body, token),
  payrollRuns: (token: string) => api.get<PayrollRun[]>('/hrms/payroll/runs', token),
  payrollRun: (id: string, token: string) => api.get<PayrollRun>(`/hrms/payroll/runs/${id}`, token),
  generatePayrollRun: (period: string, token: string) => api.post<PayrollRun>('/hrms/payroll/runs', { period }, token),
  setPayslipAdjustments: (runId: string, employeeId: string, adjustments: PayrollAdjustment[], token: string) =>
    api.put<PayrollRun>(`/hrms/payroll/runs/${runId}/payslips/${employeeId}/adjustments`, { adjustments }, token),
  finalizePayrollRun: (id: string, token: string) => api.post<PayrollRun>(`/hrms/payroll/runs/${id}/finalize`, {}, token),
  /** Marking paid names the bank files used (one per currency) or says it was paid another way (AUT-60). */
  markPayrollPaid: (id: string, payment: { bankFileIds?: string[]; method?: 'other'; note?: string }, token: string) =>
    api.post<PayrollRun>(`/hrms/payroll/runs/${id}/paid`, payment, token),
  bankDetailsList: (token: string) => api.get<BankDetailsRow[]>('/hrms/bank-details', token),
  /** Full numbers; every look is audited. */
  bankDetails: (employeeId: string, token: string) => api.get<BankDetailsFull | null>(`/hrms/employees/${employeeId}/bank-details`, token),
  setBankDetails: (employeeId: string, body: BankDetailsInput, token: string) => api.put<BankDetails>(`/hrms/employees/${employeeId}/bank-details`, body, token),
  deleteBankDetails: (employeeId: string, token: string) => api.delete(`/hrms/employees/${employeeId}/bank-details`, token),
  /** Bank and branch for an IFSC, from the server's own lists (AUT-270). */
  ifscLookup: (code: string, token: string) => api.get<IfscLookup>(`/hrms/bank-details/ifsc/${encodeURIComponent(code)}`, token),
  bankFormats: (token: string) => api.get<BankFileFormat[]>('/hrms/payroll/bank-formats', token),
  saveBankFormat: (f: BankFileFormat, token: string) =>
    f._id && !f.builtIn ? api.patch<BankFileFormat>(`/hrms/payroll/bank-formats/${f._id}`, f, token) : api.post<BankFileFormat>('/hrms/payroll/bank-formats', f, token),
  deleteBankFormat: (id: string, token: string) => api.delete(`/hrms/payroll/bank-formats/${id}`, token),
  bankFileCheck: (runId: string, currency: string | undefined, token: string) =>
    api.get<BankFilePreview>(`/hrms/payroll/runs/${runId}/bank-file/check${currency ? `?currency=${encodeURIComponent(currency)}` : ''}`, token),
  makeBankFile: (runId: string, body: { formatId?: string; currency?: string; paymentDate?: string; excludeMissing?: boolean }, token: string) =>
    api.post<BankFileMade>(`/hrms/payroll/runs/${runId}/bank-file`, body, token),
  bankFiles: (runId: string, token: string) => api.get<BankFileRecord[]>(`/hrms/payroll/runs/${runId}/bank-files`, token),
  statutoryRules: (token: string) => api.get<StatutoryRule[]>('/hrms/payroll/statutory-rules', token),
  saveStatutoryRule: (rule: StatutoryRule, token: string) =>
    rule._id ? api.patch<StatutoryRule>(`/hrms/payroll/statutory-rules/${rule._id}`, rule, token) : api.post<StatutoryRule>('/hrms/payroll/statutory-rules', rule, token),
  deleteStatutoryRule: (id: string, token: string) => api.delete(`/hrms/payroll/statutory-rules/${id}`, token),
  statutoryReport: (runId: string, token: string) => api.get<StatutoryReport>(`/hrms/payroll/runs/${runId}/statutory`, token),
  payslipHtml: (runId: string, employeeId: string, token: string) =>
    api.get<{ html: string }>(`/hrms/payroll/runs/${runId}/payslips/${employeeId}`, token),
};

// ── Assets / CMDB ────────────────────────────────────────────────────────────
export interface Asset {
  _id: string;
  assetTag: string;
  name: string;
  category: string;
  status: string;
  serialNumber?: string;
  manufacturer?: string;
  deviceModel?: string;
  assignedUserId?: string | { _id: string; name: string; email?: string } | null;
  accountId?: string | { _id: string; name: string } | null;
  vendorAccountId?: string | { _id: string; name: string } | null;
  purchaseOrderId?: string | { _id: string; poNumber?: string } | null;
  /** False once it was handed out, came from a PO or was retired: retire or dispose instead (AUT-205). */
  canDelete?: boolean;
  retiredAt?: string;
  disposedAt?: string;
  disposalMethod?: string;
  history?: AssetMove[];
  location?: string;
  purchaseDate?: string;
  purchaseCost?: number;
  currency: string;
  warrantyExpiry?: string;
  amcExpiry?: string;
  ipAddress?: string;
  hostname?: string;
  environment?: string;
  notes?: string;
  ownerTeamId?: string | { _id: string; name: string } | null;
  /** Installed software and its end of support (AUT-272). */
  installedSoftware?: AssetSoftware[];
}
export interface AssetSoftware {
  /** A product from the list, or empty for software typed by hand. */
  product?: string;
  name: string;
  version?: string;
  /** End of support typed by hand, for software the list doesn't have. */
  eolOn?: string;
  support?: { state: 'supported' | 'ending' | 'ended' | 'unknown'; endsOn?: string; cycle?: string; label: string };
}
export interface SoftwareCatalogProduct {
  id: string;
  name: string;
  category: string;
  cycles: Array<{ cycle: string; label: string; eol: string | boolean; lts: boolean }>;
}

export interface AssetLicense {
  _id: string;
  name: string;
  vendor?: string;
  vendorAccountId?: string | { _id: string; name: string };
  status: string;
  seatsTotal: number;
  /** Counted from the people holding a seat (AUT-204). */
  seatsUsed: number;
  seatsFree?: number;
  overAllocated?: boolean;
  assignedUserIds?: Array<{ _id: string; name: string; email?: string }>;
  seatCost?: number;
  /** How often seatCost is billed (AUT-206). */
  billingPeriod?: 'monthly' | 'yearly';
  /** Installed software whose name contains this counts as a copy (AUT-210). */
  softwareMatch?: string;
  currency: string;
  renewalDate?: string;
  notes?: string;
  /** Licence lifecycle (AUT-213). */
  ownerUserId?: string | null;
  reclaimAfterDays?: number;
  decisionLeadDays?: number;
  cancelAt?: string | null;
}

/** One move in an asset's life (AUT-205). */
export interface AssetMove {
  _id?: string;
  action: 'created' | 'checked_out' | 'checked_in' | 'transferred' | 'repair' | 'retired' | 'disposed' | 'restored';
  fromUserId?: { _id: string; name: string } | null;
  toUserId?: { _id: string; name: string } | null;
  by?: { _id: string; name: string } | null;
  status: string;
  at: string;
  condition?: string;
  note?: string;
}

export const assetsApi = {
  /** Software and end-of-support dates for the picker (AUT-272). */
  softwareCatalog: (token: string) => api.get<SoftwareCatalogProduct[]>('/assets/software/catalog', token),
  softwareSettings: (token: string) => api.get<{ soonDays: number }>('/assets/software/settings', token),
  saveSoftwareSettings: (soonDays: number, token: string) => api.put<{ soonDays: number }>('/assets/software/settings', { soonDays }, token),
  ownerTeams: (token: string) => api.get<Array<{ _id: string; name: string; color?: string }>>('/assets/owner-teams', token),
  dashboard: (token: string) => api.get('/assets/dashboard', token),
  list: (token: string, params?: { category?: string; status?: string; warrantyWithinDays?: number; warrantyExpired?: boolean; amcWithinDays?: number; amcExpired?: boolean; search?: string; software?: 'ended' | 'ending' }) => {
    const p = new URLSearchParams();
    if (params?.software) p.set('software', params.software);
    if (params?.category) p.set('category', params.category);
    if (params?.status) p.set('status', params.status);
    if (params?.warrantyWithinDays != null) p.set('warrantyWithinDays', String(params.warrantyWithinDays));
    if (params?.warrantyExpired) p.set('warrantyExpired', 'true');
    if (params?.amcWithinDays != null) p.set('amcWithinDays', String(params.amcWithinDays));
    if (params?.amcExpired) p.set('amcExpired', 'true');
    if (params?.search) p.set('search', params.search);
    const q = p.toString();
    return api.get<Asset[]>(`/assets/assets${q ? `?${q}` : ''}`, token);
  },
  create: (data: Record<string, unknown>, token: string) => api.post<Asset>('/assets/assets', data, token),
  update: (id: string, data: Record<string, unknown>, token: string) => api.patch<Asset>(`/assets/assets/${id}`, data, token),
  remove: (id: string, token: string) => api.delete(`/assets/assets/${id}`, token),
  get: (id: string, token: string) => api.get<Asset>(`/assets/assets/${id}`, token),
  /** Give it to someone; from another person it's a transfer (AUT-205). */
  checkOut: (id: string, data: { userId: string; condition?: string; note?: string; date?: string }, token: string) => api.post<Asset>(`/assets/assets/${id}/check-out`, data, token),
  checkIn: (id: string, data: { status?: 'in_stock' | 'in_repair'; condition?: string; note?: string; date?: string }, token: string) => api.post<Asset>(`/assets/assets/${id}/check-in`, data, token),
  retire: (id: string, data: { dispose?: boolean; disposalMethod?: string; note?: string; date?: string }, token: string) => api.post<Asset>(`/assets/assets/${id}/retire`, data, token),
  restore: (id: string, token: string) => api.post<Asset>(`/assets/assets/${id}/restore`, {}, token),
  settings: (token: string) => api.get<{ prefix: string; padding: number }>('/assets/settings', token),
  saveSettings: (data: { assetTagPrefix?: string; assetTagPadding?: number }, token: string) => api.put<{ prefix: string; padding: number }>('/assets/settings', data, token),
  assignSeat: (id: string, userId: string, token: string) => api.post<AssetLicense>(`/assets/licenses/${id}/seats`, { userId }, token),
  releaseSeat: (id: string, userId: string, token: string) => api.delete<AssetLicense>(`/assets/licenses/${id}/seats/${userId}`, token),
  listLicenses: (token: string, params?: { status?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<AssetLicense[]>(`/assets/licenses${q}`, token);
  },
  createLicense: (data: Record<string, unknown>, token: string) => api.post<AssetLicense>('/assets/licenses', data, token),
  updateLicense: (id: string, data: Record<string, unknown>, token: string) => api.patch<AssetLicense>(`/assets/licenses/${id}`, data, token),
  removeLicense: (id: string, token: string) => api.delete(`/assets/licenses/${id}`, token),
};

// ── Device lifecycle (AUT-211) ────────────────────────────────────────────────
type NamedUser = { _id: string; name: string; email?: string };
type TaggedAsset = { _id: string; name: string; assetTag: string; category?: string };
export type DeviceCondition = 'new' | 'good' | 'fair' | 'damaged' | 'not_working';
export interface DeviceRequest {
  _id: string;
  number: string;
  requesterId: string | NamedUser;
  category: string;
  reason: string;
  urgency: 'low' | 'normal' | 'high';
  status: 'pending_approval' | 'approved' | 'rejected' | 'ordering' | 'fulfilled' | 'cancelled';
  decisionNote?: string;
  assetId?: string | TaggedAsset | null;
  purchaseOrderId?: string | { _id: string; poNumber: string; status: string } | null;
  createdAt: string;
}
export interface AssetHandover {
  _id: string;
  assetId: string | TaggedAsset;
  userId: string | NamedUser;
  conditionOut: DeviceCondition;
  noteOut?: string;
  handedOverAt: string;
  handedOverBy?: string | NamedUser;
  acknowledgedAt?: string;
  conditionAcknowledged?: DeviceCondition;
  acknowledgeNote?: string;
  photoUrls?: string[];
  policyVersion?: number;
  returnedAt?: string;
  conditionIn?: DeviceCondition;
  noteIn?: string;
  checkedInBy?: string | NamedUser;
}
export interface AssetRepair {
  _id: string;
  assetId: string | TaggedAsset;
  vendorAccountId?: string | { _id: string; name: string } | null;
  vendorName?: string;
  ticketRef?: string;
  problem?: string;
  sentAt: string;
  expectedReturn?: string;
  holderUserId?: string | NamedUser | null;
  loanerAssetId?: string | TaggedAsset | null;
  status: 'open' | 'closed';
  returnedAt?: string;
  cost?: number;
  currency?: string;
  expenseId?: string;
  outcome?: string;
}
export interface AssetDisposal {
  status: 'pending' | 'approved' | 'rejected';
  method: string;
  party?: string;
  value?: number;
  currency?: string;
  disposedOn?: string;
  wipeCertificateUrl?: string;
  wipeNotNeededReason?: string;
  notes?: string;
  requestedBy?: string | NamedUser;
  requestedAt?: string;
  approvedBy?: string | NamedUser;
  approvedAt?: string;
  decisionNote?: string;
}
export type LifecycleAsset = Omit<Asset, 'assignedUserId'> & { assignedUserId?: string | NamedUser | null; disposal?: AssetDisposal & { gainOrLoss?: number; postingNote?: string }; assetClassId?: string | null; capitalisedOn?: string; capitalisedCost?: number; accumulatedDepreciation?: number; depreciatedThrough?: string };
export interface AssetStory { asset: LifecycleAsset; handovers: AssetHandover[]; repairs: AssetRepair[]; requests: Array<{ _id: string; number: string; category: string; status: string }> }
export interface StockTakeRow { _id: string; name: string; location?: string; status: 'open' | 'closed'; expected: number; scanned: number; missing: number | null; createdAt: string; closedAt?: string }
type StockAsset = TaggedAsset & { status: string; location?: string; assignedUserId?: NamedUser | null };
export interface StockTake { _id: string; name: string; location?: string; status: 'open' | 'closed'; expected: number; found: StockAsset[]; missing: StockAsset[]; unexpected: StockAsset[]; unknownTags: string[]; createdAt: string; closedAt?: string }
export interface LifecycleSettings { acceptableUsePolicyId: string | null; acceptableUsePolicy: { _id: string; title: string; version: number; status: string } | null; repairExpenseCategory: string }
export interface MyDevices { requests: DeviceRequest[]; handovers: AssetHandover[]; policy: { _id: string; title: string; version: number } | null }

export const lifecycleApi = {
  settings: (token: string) => api.get<LifecycleSettings>('/assets/lifecycle/settings', token),
  saveSettings: (body: Partial<LifecycleSettings>, token: string) => api.patch<LifecycleSettings>('/assets/lifecycle/settings', body, token),
  requests: (token: string, status?: string) => api.get<DeviceRequest[]>(`/assets/lifecycle/requests${status ? `?status=${encodeURIComponent(status)}` : ''}`, token),
  fulfil: (id: string, body: { assetId: string; condition?: DeviceCondition; note?: string }, token: string) => api.post<DeviceRequest>(`/assets/lifecycle/requests/${id}/fulfil`, body, token),
  order: (id: string, body: Record<string, unknown>, token: string) => api.post<DeviceRequest>(`/assets/lifecycle/requests/${id}/order`, body, token),
  cancelRequest: (id: string, token: string) => api.post<DeviceRequest>(`/assets/lifecycle/requests/${id}/cancel`, {}, token),
  handovers: (token: string, query: { open?: boolean; unacknowledged?: boolean } = {}) =>
    api.get<AssetHandover[]>(`/assets/lifecycle/handovers?${new URLSearchParams(Object.entries(query).filter(([, v]) => v).map(([k]) => [k, 'true'])).toString()}`, token),
  checkOut: (assetId: string, body: { userId: string; condition?: DeviceCondition; note?: string }, token: string) => api.post<AssetStory>(`/assets/lifecycle/assets/${assetId}/check-out`, body, token),
  checkIn: (assetId: string, body: { condition?: DeviceCondition; note?: string }, token: string) => api.post<AssetStory>(`/assets/lifecycle/assets/${assetId}/check-in`, body, token),
  history: (assetId: string, token: string) => api.get<AssetStory>(`/assets/lifecycle/assets/${assetId}/history`, token),
  byTag: (tag: string, token: string) => api.get<AssetStory>(`/assets/lifecycle/tag/${encodeURIComponent(tag)}`, token),
  repairs: (token: string, status?: string) => api.get<AssetRepair[]>(`/assets/lifecycle/repairs${status ? `?status=${status}` : ''}`, token),
  startRepair: (assetId: string, body: Record<string, unknown>, token: string) => api.post<AssetStory>(`/assets/lifecycle/assets/${assetId}/repair`, body, token),
  closeRepair: (repairId: string, body: Record<string, unknown>, token: string) => api.post<AssetStory>(`/assets/lifecycle/repairs/${repairId}/close`, body, token),
  disposals: (token: string, status?: string) => api.get<LifecycleAsset[]>(`/assets/lifecycle/disposals${status ? `?status=${status}` : ''}`, token),
  dispose: (assetId: string, body: Record<string, unknown>, token: string) => api.post<AssetStory>(`/assets/lifecycle/assets/${assetId}/dispose`, body, token),
  decideDisposal: (assetId: string, decision: 'approve' | 'reject', note: string, token: string) => api.post<AssetStory>(`/assets/lifecycle/assets/${assetId}/disposal-decision`, { decision, note }, token),
  stockTakes: (token: string) => api.get<StockTakeRow[]>('/assets/lifecycle/stock-takes', token),
  stockTake: (id: string, token: string) => api.get<StockTake>(`/assets/lifecycle/stock-takes/${id}`, token),
  startStockTake: (body: { name?: string; location?: string }, token: string) => api.post<StockTake>('/assets/lifecycle/stock-takes', body, token),
  scan: (id: string, tag: string, token: string) =>
    api.post<{ tag: string; known: boolean; asset: TaggedAsset | null; alreadyScanned: boolean; stockTake: StockTake }>(`/assets/lifecycle/stock-takes/${id}/scan`, { tag }, token),
  closeStockTake: (id: string, token: string) => api.post<StockTake>(`/assets/lifecycle/stock-takes/${id}/close`, {}, token),
  // Me
  myDevices: (token: string) => api.get<MyDevices>('/me/hr/devices', token),
  requestDevice: (body: { category: string; reason: string; urgency?: string }, token: string) => api.post<DeviceRequest>('/me/hr/device-requests', body, token),
  cancelMyRequest: (id: string, token: string) => api.post<DeviceRequest>(`/me/hr/device-requests/${id}/cancel`, {}, token),
  acknowledge: (id: string, body: { condition: DeviceCondition; note?: string; photoUrls?: string[]; acceptPolicy?: boolean; policyVersion?: number }, token: string) =>
    api.post<AssetHandover>(`/me/hr/handovers/${id}/acknowledge`, body, token),
};

// ── Fixed-asset accounting (AUT-212) ─────────────────────────────────────────
export type DepreciationMethod = 'straight_line' | 'declining_balance';
export interface AssetClassRow {
  _id: string;
  name: string;
  categories: string[];
  method: DepreciationMethod;
  usefulLifeMonths: number;
  salvagePercent: number;
  decliningRatePercent?: number | null;
  assetAccountId?: string;
  accumulatedAccountId?: string;
  expenseAccountId?: string;
  gainLossAccountId?: string;
  active: boolean;
  assetCount?: number;
}
export interface UncapitalisedAsset { _id: string; name: string; assetTag: string; category: string; purchaseCost?: number; currency?: string; purchaseDate?: string; suggestedClass: { _id: string; name: string } | null }
export interface DepreciationRunRow {
  _id: string;
  period: string;
  status: 'draft' | 'approved' | 'posting' | 'posted';
  lines?: Array<{ assetId: string; assetTag: string; name: string; classId: string; currency: string; months: number; amount: number; accumulatedBefore: number; accumulatedAfter: number; bookValueAfter: number }>;
  totals: Array<{ classId: string; className: string; currency: string; amount: number; journalNumber?: string }>;
  createdBy?: { _id: string; name: string } | string;
  approvedBy?: { _id: string; name: string } | string | null;
  postedBy?: { _id: string; name: string } | string | null;
  postedAt?: string;
}
export interface RegisterRow { group: string; currency: string; openingCost: number; additions: number; disposals: number; closingCost: number; openingDepreciation: number; depreciation: number; disposedDepreciation: number; closingDepreciation: number; bookValue: number; assets: number }
export interface FixedAssetRegister { from: string; to: string; groupBy: string; baseCurrency: string; rows: RegisterRow[]; ledgerCheck: Array<{ account: string; kind: string; ledger: number; register: number; difference: number }> }

export const depreciationApi = {
  chart: (token: string) => api.get<Array<{ _id: string; code: string; name: string; type: string }>>('/accounts/books/chart', token),
  classes: (token: string) => api.get<AssetClassRow[]>('/assets/depreciation/classes', token),
  saveClass: (c: Partial<AssetClassRow>, token: string) => (c._id ? api.patch<AssetClassRow>(`/assets/depreciation/classes/${c._id}`, c, token) : api.post<AssetClassRow>('/assets/depreciation/classes', c, token)),
  deleteClass: (id: string, token: string) => api.delete(`/assets/depreciation/classes/${id}`, token),
  uncapitalised: (token: string) => api.get<UncapitalisedAsset[]>('/assets/depreciation/uncapitalised', token),
  capitalise: (assetId: string, body: { classId: string | null; capitalisedOn?: string; cost?: number }, token: string) => api.post(`/assets/depreciation/assets/${assetId}/capitalise`, body, token),
  runs: (token: string) => api.get<DepreciationRunRow[]>('/assets/depreciation/runs', token),
  run: (id: string, token: string) => api.get<DepreciationRunRow>(`/assets/depreciation/runs/${id}`, token),
  createRun: (period: string, token: string) => api.post<DepreciationRunRow>('/assets/depreciation/runs', { period }, token),
  refreshRun: (id: string, token: string) => api.post<DepreciationRunRow>(`/assets/depreciation/runs/${id}/refresh`, {}, token),
  approveRun: (id: string, token: string) => api.post<DepreciationRunRow>(`/assets/depreciation/runs/${id}/approve`, {}, token),
  postRun: (id: string, token: string) => api.post<DepreciationRunRow>(`/assets/depreciation/runs/${id}/post`, {}, token),
  deleteRun: (id: string, token: string) => api.delete(`/assets/depreciation/runs/${id}`, token),
  register: (q: { from: string; to: string; groupBy: string }, token: string) => api.get<FixedAssetRegister>(`/assets/depreciation/register?${new URLSearchParams(q).toString()}`, token),
};

// ── Licence lifecycle (AUT-213) ───────────────────────────────────────────────
export interface LicenceSeat { userId: string; name: string; email?: string; source: 'manual' | 'rule'; assignedAt: string | null; lastUsedAt: string | null; usageSource: string | null; warnedAt: string | null; installed: boolean | null }
export interface LicenceSeats { licence: { _id: string; name: string; seatsTotal: number; softwareMatch: string | null; reclaimAfterDays: number }; seats: LicenceSeat[] }
export interface LicenceRule { _id: string; licenseId: string | { _id: string; name: string }; name: string; teamIds: Array<string | { _id: string; name: string }>; departments: string[]; designations: string[]; levels: string[]; roleIds: string[]; action: 'assign' | 'task'; active: boolean }
export interface ReclaimRow { licenseId: string; licence: string; userId: string; name: string; reason: string; lastUsedAt: string | null; warnedAt: string | null; canReclaimFrom: string | null; yearlySaving: number; currency: string }
export interface RenewalDecision {
  _id: string;
  licenseId: { _id: string; name: string; vendor?: string; seatsTotal: number; currency: string; vendorAccountId?: string } | string;
  renewalDate: string;
  status: 'open' | 'pending_approval' | 'decided' | 'rejected';
  snapshot: { seatsTotal: number; assigned: number; installed: number | null; unusedSeats: number; utilisationPercent: number; annualCost: number; currency: string; suggestedSeats: number; suggestedSaving: number };
  choice?: 'renew' | 'reduce' | 'cancel';
  newSeats?: number;
  annualChange?: number;
  note?: string;
  decidedBy?: { _id: string; name: string } | string;
  rejectionNote?: string;
  purchaseOrderId?: string;
  appliedAt?: string;
}
export interface LicenceCompliance {
  products: Array<{ _id: string; name: string; bought: number; assigned: number; installed: number | null; status: 'over' | 'under' | 'ok'; gap: number; unusedYearlyCost: number; yearlyCost: number; currency: string; utilisationPercent: number }>;
  perTeam: Array<{ teamId: string; team: string; seats: number; yearlyCost: Array<{ currency: string; amount: number }> }>;
}

export const licenceApi = {
  settings: (token: string) => api.get<{ licenceApprovalAbove: number | null }>('/assets/licence-management/settings', token),
  saveSettings: (body: { licenceApprovalAbove: number | null }, token: string) => api.patch<{ licenceApprovalAbove: number | null }>('/assets/licence-management/settings', body, token),
  seats: (id: string, token: string) => api.get<LicenceSeats>(`/assets/licence-management/licences/${id}/seats`, token),
  giveSeat: (id: string, userId: string, token: string) => api.post<LicenceSeats>(`/assets/licence-management/licences/${id}/seats`, { userId }, token),
  takeSeat: (id: string, userId: string, token: string) => api.post<LicenceSeats>(`/assets/licence-management/licences/${id}/seats/release`, { userId }, token),
  policy: (id: string, body: { ownerUserId?: string | null; reclaimAfterDays?: number; decisionLeadDays?: number }, token: string) => api.patch(`/assets/licence-management/licences/${id}/policy`, body, token),
  openDecision: (id: string, token: string) => api.post<RenewalDecision>(`/assets/licence-management/licences/${id}/decision`, {}, token),
  rules: (token: string) => api.get<LicenceRule[]>('/assets/licence-management/rules', token),
  saveRule: (r: Partial<LicenceRule>, token: string) => (r._id ? api.patch<LicenceRule>(`/assets/licence-management/rules/${r._id}`, r, token) : api.post<LicenceRule>('/assets/licence-management/rules', r, token)),
  deleteRule: (id: string, token: string) => api.delete(`/assets/licence-management/rules/${id}`, token),
  applyRules: (token: string) => api.post<{ given: number; asked: number; taken: number }>('/assets/licence-management/rules/apply', {}, token),
  reclaim: (token: string) => api.get<ReclaimRow[]>('/assets/licence-management/reclaim', token),
  warn: (licenseId: string, userId: string, token: string) => api.post('/assets/licence-management/reclaim/warn', { licenseId, userId }, token),
  take: (licenseId: string, userId: string, token: string) => api.post('/assets/licence-management/reclaim/take', { licenseId, userId }, token),
  decisions: (token: string) => api.get<RenewalDecision[]>('/assets/licence-management/decisions', token),
  decide: (id: string, body: { choice: string; newSeats?: number; note?: string; raisePo?: boolean; vendorAccountId?: string }, token: string) => api.post<RenewalDecision>(`/assets/licence-management/decisions/${id}`, body, token),
  reopen: (id: string, token: string) => api.post<RenewalDecision>(`/assets/licence-management/decisions/${id}/reopen`, {}, token),
  compliance: (token: string) => api.get<LicenceCompliance>('/assets/licence-management/compliance', token),
};

// ── CMDB (AUT-207) ────────────────────────────────────────────────────────────
export type CiFieldType = 'text' | 'number' | 'date' | 'list' | 'secret_ref';
export interface CiFieldDef { key: string; label: string; type: CiFieldType; options?: string[]; required?: boolean }
export interface CiType { _id: string; key: string; name: string; description?: string; expiryField?: string; fields: CiFieldDef[]; builtIn: boolean; ciCount?: number }
export type CiLifecycle = 'planned' | 'active' | 'maintenance' | 'retired';
export type CiRelationKind = 'runs_on' | 'depends_on' | 'connects_to' | 'part_of';
type Named = { _id: string; name: string };
export interface ConfigItem {
  _id: string;
  ciKey: string;
  name: string;
  typeId: string;
  typeKey: string;
  attributes: Record<string, unknown>;
  lifecycle: CiLifecycle;
  environment?: string;
  hostname?: string;
  notes?: string;
  ownerTeamId?: string | Named | null;
  assetId?: string | { _id: string; assetTag: string; name: string } | null;
  customerOrgIds?: Array<string | Named>;
  projectIds?: Array<string | (Named & { key?: string })>;
  expiresOn?: string;
  monitorAppIds?: string[];
  monitorEnvironmentIds?: string[];
  autoIncident?: boolean;
}
export interface CiRelationRow { _id: string; kind: CiRelationKind; direction: 'in' | 'out'; note?: string; other: { _id: string; ciKey: string; name: string; typeKey: string; lifecycle: string } | null }
export interface CiEvent { _id: string; kind: string; summary: string; at: string; changes?: Array<{ field: string; from?: unknown; to?: unknown }>; actorId?: Named | null; refType?: string; refId?: string }
export interface ConfigItemDetail extends ConfigItem { type: CiType | null; relations: CiRelationRow[]; history: CiEvent[] }
export interface CiImpactRow { _id: string; ciKey: string; name: string; typeKey: string; lifecycle: string; depth: number; via: string | null }
export interface CiImpact {
  ci: { _id: string; ciKey: string; name: string; typeKey: string };
  downstream: CiImpactRow[];
  upstream: CiImpactRow[];
  customers: Array<Named & { contracts: Array<{ _id: string; title: string; endDate?: string; sla: string | null }> }>;
  projects: Array<Named & { key?: string }>;
  openTickets: Array<{ _id: string; subject: string; status: string; priority: string; createdAt: string }>;
  edges: Array<{ from: string; to: string; kind: CiRelationKind }>;
}
export interface CmdbPickers { customers: Named[]; projects: Array<Named & { key?: string }>; teams: Named[]; assets: Array<{ _id: string; assetTag: string; name: string; category: string }>; environments: string[]; monitorApps?: Array<Named & { kind?: string }>; monitorEnvironments?: Named[] }

export const cmdbApi = {
  pickers: (token: string) => api.get<CmdbPickers>('/assets/cmdb/pickers', token),
  types: (token: string) => api.get<CiType[]>('/assets/cmdb/types', token),
  createType: (data: Partial<CiType>, token: string) => api.post<CiType>('/assets/cmdb/types', data, token),
  updateType: (id: string, data: Partial<CiType>, token: string) => api.patch<CiType>(`/assets/cmdb/types/${id}`, data, token),
  deleteType: (id: string, token: string) => api.delete(`/assets/cmdb/types/${id}`, token),
  list: (token: string, params: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
    const q = p.toString();
    return api.get<ConfigItem[]>(`/assets/cmdb/items${q ? `?${q}` : ''}`, token);
  },
  get: (id: string, token: string) => api.get<ConfigItemDetail>(`/assets/cmdb/items/${id}`, token),
  impact: (id: string, token: string) => api.get<CiImpact>(`/assets/cmdb/items/${id}/impact`, token),
  create: (data: Record<string, unknown>, token: string) => api.post<ConfigItem>('/assets/cmdb/items', data, token),
  update: (id: string, data: Record<string, unknown>, token: string) => api.patch<ConfigItem>(`/assets/cmdb/items/${id}`, data, token),
  remove: (id: string, token: string) => api.delete(`/assets/cmdb/items/${id}`, token),
  addRelation: (data: { fromCiId: string; toCiId: string; kind: CiRelationKind; note?: string }, token: string) => api.post('/assets/cmdb/relations', data, token),
  removeRelation: (id: string, token: string) => api.delete(`/assets/cmdb/relations/${id}`, token),
  tickets: (id: string, token: string) => api.get<CiTickets>(`/assets/cmdb/items/${id}/tickets`, token),
  assetTickets: (assetId: string, token: string) => api.get<CiTickets>(`/assets/cmdb/asset-tickets/${assetId}`, token),
  majorIncident: (id: string, data: { ticketIds: string[]; subject?: string; message?: string }, token: string) =>
    api.post<{ incidentId: string; subject: string; grouped: number; notified: number; affectedCustomers: string[] }>(`/assets/cmdb/items/${id}/major-incident`, data, token),
};
export type ChangeStatus = 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'in_progress' | 'closed' | 'cancelled';
export interface CmdbChange {
  _id: string;
  changeKey: string;
  title: string;
  description?: string;
  type: 'standard' | 'normal' | 'emergency';
  templateId?: string | { _id: string; name: string } | null;
  ciIds: Array<string | { _id: string; ciKey: string; name: string; typeKey?: string }>;
  risk: 'low' | 'medium' | 'high';
  impactSummary?: { items: number; customers: number; customerNames: string[]; openTickets: number };
  plan?: string;
  testPlan?: string;
  rollbackPlan?: string;
  plannedStart?: string;
  plannedEnd?: string;
  implementerId?: string | { _id: string; name: string } | null;
  status: ChangeStatus;
  requestedBy: string | { _id: string; name: string };
  decidedBy?: string | { _id: string; name: string } | null;
  decidedAt?: string;
  decisionNote?: string;
  startedAt?: string;
  closedAt?: string;
  result?: 'successful' | 'failed' | 'rolled_back';
  closeNote?: string;
  createdAt: string;
}
export interface CmdbChangeDetail extends CmdbChange {
  conflicts: Array<{ _id: string; changeKey: string; title: string; plannedStart: string; plannedEnd: string; status: string }>;
  freezes: string[];
  possiblyCaused: Array<{ _id: string; subject: string; status: string; priority: string; isIncident?: boolean; createdAt: string }>;
  approvalRequestId: string | null;
  suggestedRisk: 'low' | 'medium' | 'high' | null;
}
export interface CmdbChangeTemplate { _id: string; name: string; description?: string; plan?: string; testPlan?: string; rollbackPlan?: string; ciTypeKeys: string[]; active: boolean }
export interface CmdbChangeSettings { freezePeriods: Array<{ name: string; start: string; end: string }>; incidentWindowHours: number }

// ── Inventory import and discovery (AUT-210) ──────────────────────────────────
export interface ImportRowPlan { row: number; action: 'create' | 'update' | 'skip'; values: Record<string, unknown>; errors: string[]; matchedOn?: string; label: string }
export interface ImportPreview { target: 'asset' | 'ci'; headers: string[]; mapping: Record<string, string>; fields: Array<{ key: string; label: string }>; plans: ImportRowPlan[]; summary: { rows: number; create: number; update: number; skip: number } }
export interface DiscoveryQueueItem {
  _id: string;
  kind: 'unknown' | 'conflict';
  status: string;
  report: { hostname?: string; serial?: string; macs?: string[]; ips?: string[]; os?: string; name?: string; manufacturer?: string; model?: string; software?: Array<{ name: string }> };
  candidates: Array<{ assetId: { _id: string; assetTag: string; name: string; serialNumber?: string; hostname?: string } | string; matchedOn: string }>;
  firstSeenAt: string;
  lastSeenAt: string;
  seenCount: number;
}
export const discoveryApi = {
  templateUrl: (target: 'asset' | 'ci', typeKey?: string) => `/assets/import/template?target=${target}${typeKey ? `&typeKey=${encodeURIComponent(typeKey)}` : ''}`,
  downloadTemplate: (target: 'asset' | 'ci', typeKey: string | undefined, token: string) =>
    downloadProtectedFile(`/assets/import/template?target=${target}${typeKey ? `&typeKey=${encodeURIComponent(typeKey)}` : ''}`, token, `${target === 'ci' ? typeKey ?? 'items' : 'assets'}-template.csv`),
  preview: (data: Record<string, unknown>, token: string) => api.post<ImportPreview>('/assets/import/preview', data, token),
  commit: (data: Record<string, unknown>, token: string) => api.post<{ created: number; updated: number; failed: Array<{ row: number; error: string }> }>('/assets/import/commit', data, token),
  keys: (token: string) => api.get<Array<{ _id: string; name: string; keyPrefix: string; revokedAt?: string; lastUsedAt?: string; createdAt: string }>>('/assets/discovery/keys', token),
  createKey: (name: string, token: string) => api.post<{ _id: string; name: string; keyPrefix: string; key: string }>('/assets/discovery/keys', { name }, token),
  revokeKey: (id: string, token: string) => api.delete(`/assets/discovery/keys/${id}`, token),
  queue: (token: string) => api.get<DiscoveryQueueItem[]>('/assets/discovery/queue', token),
  accept: (id: string, data: { assetId?: string; category?: string; name?: string }, token: string) => api.post<{ resolution: string }>(`/assets/discovery/queue/${id}/accept`, data, token),
  dismiss: (id: string, token: string) => api.post(`/assets/discovery/queue/${id}/dismiss`, {}, token),
  stale: (token: string) => api.get<{ staleDays: number; assets: Array<{ _id: string; assetTag: string; name: string; category: string; hostname?: string; discovered?: { lastSeenAt?: string }; assignedUserId?: { name: string } | string }> }>('/assets/discovery/stale', token),
  settings: (token: string) => api.get<{ staleDays: number }>('/assets/discovery/settings', token),
  saveSettings: (staleDays: number, token: string) => api.patch<{ staleDays: number }>('/assets/discovery/settings', { staleDays }, token),
  compliance: (token: string) => api.get<Array<{ _id: string; name: string; softwareMatch: string; seatsTotal: number; seatsUsed: number; installed: number; over: number }>>('/assets/discovery/license-compliance', token),
};

export const changesApi = {
  list: (token: string, params: Record<string, string | undefined> = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
    return api.get<CmdbChange[]>(`/assets/cmdb/changes?${p.toString()}`, token);
  },
  calendar: (token: string, from: string, to: string) =>
    api.get<{ from: string; to: string; freezes: CmdbChangeSettings['freezePeriods']; changes: CmdbChange[] }>(`/assets/cmdb/changes/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, token),
  get: (id: string, token: string) => api.get<CmdbChangeDetail>(`/assets/cmdb/changes/${id}`, token),
  create: (data: Record<string, unknown>, token: string) => api.post<CmdbChangeDetail>('/assets/cmdb/changes', data, token),
  update: (id: string, data: Record<string, unknown>, token: string) => api.patch<CmdbChangeDetail>(`/assets/cmdb/changes/${id}`, data, token),
  action: (id: string, action: 'submit' | 'start' | 'cancel' | 'close' | 'decide', data: Record<string, unknown>, token: string) =>
    api.post<CmdbChangeDetail>(`/assets/cmdb/changes/${id}/${action}`, data, token),
  templates: (token: string) => api.get<CmdbChangeTemplate[]>('/assets/cmdb/change-templates', token),
  saveTemplate: (data: Partial<CmdbChangeTemplate>, token: string) =>
    data._id ? api.patch<CmdbChangeTemplate>(`/assets/cmdb/change-templates/${data._id}`, data, token) : api.post<CmdbChangeTemplate>('/assets/cmdb/change-templates', data, token),
  settings: (token: string) => api.get<CmdbChangeSettings>('/assets/cmdb/change-settings', token),
  saveSettings: (data: Partial<CmdbChangeSettings>, token: string) => api.patch<CmdbChangeSettings>('/assets/cmdb/change-settings', data, token),
};

export interface CiTickets {
  days: number;
  reliability: { incidents: number; resolved: number; mttrHours: number | null; mtbfHours: number | null };
  tickets: Array<{ _id: string; subject: string; status: string; priority: string; isIncident?: boolean; parentTicketId?: string; createdAt: string; resolvedAt?: string }>;
}

// ── Procurement ───────────────────────────────────────────────────────────────
export interface PurchaseOrder {
  _id: string;
  poNumber: string;
  /** AUT-331: returns of rejected items to the vendor, and a close for what was accepted. */
  returns?: Array<{ _id: string; number: string; date: string; reason: string; amount: number; vendorCreditId?: string }>;
  closedShort?: { reason: string; at: string };
  title: string;
  projectId?: string | { _id: string; name?: string; key?: string };
  vendorAccountId: string | { _id: string; name: string };
  contractId?: string | { _id: string; title?: string };
  category: string;
  status: string;
  currency: string;
  lines: PurchaseOrderLine[];
  /** Tax % on the subtotal, carried onto bills made from the PO (AUT-198). */
  taxRate?: number;
  subtotal: number;
  taxTotal: number;
  total: number;
  expectedDate?: string;
  orderedDate?: string;
  receivedDate?: string;
  /** Each delivery against the PO (AUT-199). */
  receipts?: Array<{
    _id: string;
    date: string;
    deliveryNote?: string;
    lines: Array<{ lineIndex: number; receivedQty: number; rejectedQty: number; rejectReason?: string }>;
    assetsCreated: number;
    licensesCreated: number;
  }>;
  /** Billed so far and still to bill (AUT-198). */
  billing?: { bills: number; billedTotal: number; remainingTotal: number; lines: Array<{ billedQty: number; remainingQty: number }> };
  requestedBy?: string | { _id: string; name?: string; email?: string };
  firstApprovedBy?: string | { _id: string; name?: string; email?: string };
  firstApprovedAt?: string;
  approvedBy?: string | { _id: string; name?: string; email?: string };
  approvedAt?: string;
  submittedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  notes?: string;
  /** Set when making assets after the last delivery stopped part-way; Retry finishes it (AUT-203). */
  provisionError?: string;
  department?: string;
  purchaseRequestId?: string;
  /** Project and department budget left (AUT-201), for POs not yet approved. */
  budget?: PoBudgetCheck;
  budgetWarning?: string;
  sentToVendorAt?: string;
  sentToVendorEmail?: string;
  sentToVendorCount?: number;
}

export interface PoBudgetCheck {
  lines: Array<{ kind: 'project' | 'department'; name: string; budget: number; currency: string; committed: number; remainingBefore: number; remainingAfter: number; over: boolean; notCompared?: string }>;
  over: boolean;
  action: 'warn' | 'block';
  message?: string;
}

/** A request to buy something, raised from Me (AUT-201). */
export interface PurchaseRequest {
  _id: string;
  number: string;
  requestedBy: { _id: string; name: string; email?: string } | string;
  item: string;
  reason: string;
  details?: string;
  quantity: number;
  estimatedCost: number;
  currency: string;
  projectId?: { _id: string; name?: string; key?: string } | string | null;
  department?: string;
  neededBy?: string;
  status: 'submitted' | 'quoting' | 'converted' | 'rejected' | 'cancelled';
  quotes: Array<{ _id: string; vendorAccountId: { _id: string; name: string } | string; amount: number; currency: string; validUntil?: string; leadTimeDays?: number; reference?: string; notes?: string; addedAt: string; file?: { originalName: string; mimeType?: string; size?: number } }>;
  chosenQuoteId?: string;
  choiceReason?: string;
  rejectReason?: string;
  purchaseOrderId?: { _id: string; poNumber: string; status: string; total?: number; currency?: string; sentToVendorAt?: string } | null;
  createdAt: string;
}

export interface PurchaseOrderLine {
  description: string;
  quantity: number;
  /** Unit of the quantity (AUT-269). */
  unit?: string;
  unitPrice: number;
  amount: number;
  receivedQty?: number;
  rejectedQty?: number;
  /** Rejected items sent back, and what was cancelled when the PO was closed short (AUT-331). */
  returnedQty?: number;
  cancelledQty?: number;
  /** What receiving the line makes: assets, a licence, or nothing (AUT-199). Unset: the category default. */
  provision?: 'asset' | 'license' | 'none';
  assetCategory?: string;
}

export interface ProcurementApproverLimit {
  userId?: string;
  roleId?: string;
  maxAmount: number;
}

export interface ProcurementSettings {
  singleApproverLimit: number | null;
  maxOrderAmount: number | null;
  secondApproverIds: string[];
  approverLimits: ProcurementApproverLimit[];
  poNumberPrefix?: string;
  poNumberPadding?: number;
  /** Bills from a PO are matched to what was ordered or what was received, within a tolerance (AUT-198). */
  billMatchBasis?: 'ordered' | 'received';
  billTolerancePercent?: number;
  billOverAction?: 'block' | 'approval';
  /** New vendors wait for approval before POs or bills go to them (AUT-200). */
  requireVendorApproval?: boolean;
  /** Vendor document kinds that must be on file and valid before a PO goes to the vendor (AUT-332). */
  requiredVendorDocuments?: string[];
  /** Over-budget POs get a warning or are refused (AUT-201). */
  budgetAction?: 'warn' | 'block';
  departmentBudgets?: Array<{ department: string; year: number; amount: number; currency: string }>;
  poTerms?: string;
  /** Read-only: the workspace base currency new POs start in. */
  defaultCurrency?: string;
}

export interface ProcurementApprover {
  _id: string;
  name: string;
  email: string;
}

/** A vendor's Procurement record (AUT-200). Bank account numbers come masked. */
export interface VendorProfile {
  approvalStatus: 'approved' | 'pending_approval' | 'rejected';
  submittedBy: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  active: boolean;
  deactivatedAt: string | null;
  deactivationReason: string | null;
  paymentTermsDays: number | null;
  taxRegistrations: Array<{ _id?: string; kind: string; number: string; country?: string }>;
  bankAccounts: Array<{ _id: string; accountName: string; bankName: string; accountNumber: string; hasIban: boolean; routingType: string; routingCode: string; currency: string; primary: boolean }>;
  contacts: Array<{ _id?: string; name: string; email?: string; phone?: string; role?: string; primary?: boolean }>;
  documents: Array<{ _id: string; kind: string; title: string; originalName: string; size: number; expiresOn: string | null; uploadedAt: string }>;
}

export interface VendorListRow extends CrmAccount {
  billingAddress?: string;
  vendor?: {
    approvalStatus: VendorProfile['approvalStatus'];
    active: boolean;
    paymentTermsDays: number | null;
    taxRegistrations: VendorProfile['taxRegistrations'];
    primaryContact: VendorProfile['contacts'][number] | null;
    bankAccounts: number;
    documents: number;
    /** Kinds whose newest document has expired (AUT-332). */
    expiredDocuments?: string[];
  };
}

export interface Vendor360 {
  account: CrmAccount & { billingAddress?: string };
  profile: VendorProfile;
  purchaseOrders: Array<{ _id: string; poNumber: string; title: string; status: string; total: number; currency: string; expectedDate: string | null; receivedDate: string | null }>;
  bills: Array<{ _id: string; number: string; vendorBillRef: string | null; status: string; total: number; amountPaid: number; currency: string; billDate: string; dueDate: string | null }>;
  stats: {
    purchaseOrders: number;
    openPurchaseOrders: number;
    bills: number;
    spendByCurrency: Record<string, { billed: number; paid: number; open: number }>;
    deliveriesDue: number;
    onTimeDeliveryRate: number | null;
    lateOpenOrders: number;
    unitsAccepted: number;
    unitsRejected: number;
    rejectionRate: number | null;
  };
}

export const procurementApi = {
  dashboard: (token: string) => api.get('/procurement/dashboard', token),
  settings: (token: string) => api.get<ProcurementSettings>('/procurement/settings', token),
  updateSettings: (data: Partial<ProcurementSettings>, token: string) =>
    api.put<ProcurementSettings>('/procurement/settings', data, token),
  listApprovers: (token: string) => api.get<ProcurementApprover[]>('/procurement/approvers', token),
  listVendors: (token: string) => api.get<VendorListRow[]>('/procurement/vendors', token),
  createVendor: (data: Record<string, unknown>, token: string) => api.post<VendorListRow>('/procurement/vendors', data, token),
  getVendor: (id: string, token: string) => api.get<Vendor360>(`/procurement/vendors/${id}`, token),
  updateVendor: (id: string, data: Record<string, unknown>, token: string) => api.patch<Vendor360>(`/procurement/vendors/${id}`, data, token),
  deactivateVendor: (id: string, reason: string, token: string) => api.post<Vendor360>(`/procurement/vendors/${id}/deactivate`, { reason }, token),
  reactivateVendor: (id: string, token: string) => api.post<Vendor360>(`/procurement/vendors/${id}/reactivate`, {}, token),
  addVendorBank: (id: string, data: Record<string, unknown>, token: string) => api.post<Vendor360>(`/procurement/vendors/${id}/bank-accounts`, data, token),
  removeVendorBank: (id: string, bankId: string, token: string) => api.delete<Vendor360>(`/procurement/vendors/${id}/bank-accounts/${bankId}`, token),
  revealVendorBank: (id: string, bankId: string, token: string) =>
    api.get<{ accountNumber: string; iban: string | null }>(`/procurement/vendors/${id}/bank-accounts/${bankId}/reveal`, token),
  addVendorDocument: (id: string, fields: { kind: string; title?: string; expiresOn?: string }, file: File, token: string) =>
    sendForm<Vendor360>('POST', `/procurement/vendors/${id}/documents`, fields, file, token),
  removeVendorDocument: (id: string, docId: string, token: string) => api.delete<Vendor360>(`/procurement/vendors/${id}/documents/${docId}`, token),
  openVendorDocument: (id: string, docId: string, token: string) => openProtectedFile(`/procurement/vendors/${id}/documents/${docId}/file`, token),
  submitVendor: (id: string, token: string) => api.post<Vendor360>(`/procurement/vendors/${id}/submit`, {}, token),
  decideVendor: (id: string, decision: 'approve' | 'reject', note: string, token: string) =>
    api.post<Vendor360>(`/procurement/vendors/${id}/decision`, { decision, note }, token),
  closePoShort: (id: string, reason: string, token: string) => api.post<PurchaseOrder>(`/procurement/pos/${id}/close-short`, { reason }, token),
  returnToVendor: (id: string, data: { lines: Array<{ lineIndex: number; qty: number }>; reason: string; reference?: string }, token: string) =>
    api.post<{ _id: string; number: string; amount: number }>(`/procurement/pos/${id}/returns`, data, token),
  creditForReturn: (id: string, returnId: string, token: string) =>
    api.post<{ number?: string; amount: number; applied: Array<{ bill: string; amount: number }>; leftOpen: number }>(`/procurement/pos/${id}/returns/${returnId}/credit`, {}, token),
  receivePo: (id: string, data: { date?: string; deliveryNote?: string; lines: Array<{ lineIndex: number; receivedQty: number; rejectedQty: number; rejectReason?: string }> }, token: string) =>
    api.post<PurchaseOrder & { provisioned?: { assetsCreated: number; licensesCreated: number } }>(`/procurement/pos/${id}/receipts`, data, token),
  listPos: (token: string, params?: { status?: string; vendorAccountId?: string; category?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<PurchaseOrder[]>(`/procurement/pos${q}`, token);
  },
  createPo: (data: Record<string, unknown>, token: string) => api.post<PurchaseOrder>('/procurement/pos', data, token),
  updatePo: (id: string, data: Record<string, unknown>, token: string) => api.patch<PurchaseOrder>(`/procurement/pos/${id}`, data, token),
  transitionPo: (id: string, status: string, token: string, reason?: string) =>
    api.patch<PurchaseOrder & { awaitingSecondApproval?: boolean }>(`/procurement/pos/${id}/status`, reason ? { status, reason } : { status }, token),
  removePo: (id: string, token: string) => api.delete(`/procurement/pos/${id}`, token),
  /** Finish making assets after a receipt that stopped part-way (AUT-203). */
  retryProvisioning: (id: string, token: string) => api.post<PurchaseOrder & { provisioned: { assetsCreated: number; licensesCreated: number } }>(`/procurement/pos/${id}/provision`, {}, token),
  poBudget: (id: string, token: string) => api.get<PoBudgetCheck>(`/procurement/pos/${id}/budget`, token),
  openPoPdf: (id: string, token: string) => openProtectedFile(`/procurement/pos/${id}/pdf`, token),
  sendPo: (id: string, data: { to?: string; message?: string; manual?: boolean }, token: string) => api.post<PurchaseOrder>(`/procurement/pos/${id}/send`, data, token),
  listRequests: (token: string, status?: string) => api.get<PurchaseRequest[]>(`/procurement/requests${status ? `?status=${encodeURIComponent(status)}` : ''}`, token),
  getRequest: (id: string, token: string) => api.get<PurchaseRequest>(`/procurement/requests/${id}`, token),
  addQuote: (id: string, data: Record<string, unknown>, token: string, file?: File | null) =>
    file ? sendForm<PurchaseRequest>('POST', `/procurement/requests/${id}/quotes`, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])), file, token) : api.post<PurchaseRequest>(`/procurement/requests/${id}/quotes`, data, token),
  /** AUT-334: the vendor's quote file, from the request or from the PO raised with it. */
  openQuoteFile: (id: string, quoteId: string, token: string) => openProtectedFile(`/procurement/requests/${id}/quotes/${quoteId}/file`, token),
  openPoQuoteFile: (poId: string, token: string) => openProtectedFile(`/procurement/pos/${poId}/quote-file`, token),
  removeQuote: (id: string, quoteId: string, token: string) => api.delete<PurchaseRequest>(`/procurement/requests/${id}/quotes/${quoteId}`, token),
  chooseQuote: (id: string, quoteId: string, reason: string, token: string) => api.post<PurchaseRequest>(`/procurement/requests/${id}/choose`, { quoteId, reason }, token),
  rejectRequest: (id: string, reason: string, token: string) => api.post<PurchaseRequest>(`/procurement/requests/${id}/reject`, { reason }, token),
  convertRequest: (id: string, data: Record<string, unknown>, token: string) => api.post<PurchaseRequest>(`/procurement/requests/${id}/convert`, data, token),
  myRequests: (token: string) => api.get<PurchaseRequest[]>('/me/hr/purchase-requests', token),
  createMyRequest: (data: Record<string, unknown>, token: string) => api.post<PurchaseRequest>('/me/hr/purchase-requests', data, token),
  cancelMyRequest: (id: string, token: string) => api.post<PurchaseRequest>(`/me/hr/purchase-requests/${id}/cancel`, {}, token),
};

// ── Accounts (finance) ─────────────────────────────────────────────────────────
export interface AccountExpense {
  _id: string;
  reference: string;
  description: string;
  category: string;
  status: string;
  vendorAccountId?: string | { _id: string; name: string };
  purchaseOrderId?: string | { _id: string; poNumber?: string };
  projectId?: string | { _id: string; name?: string; key?: string };
  amount: number;
  currency: string;
  expenseDate: string;
  paidDate?: string;
  notes?: string;
  submittedBy?: string | { _id: string; name?: string };
  approvedBy?: string | { _id: string; name?: string };
  firstApprovedBy?: string | { _id: string; name?: string };
  firstApprovedAt?: string;
  /** Why an approved or paid claim was voided (AUT-162). */
  voidReason?: string;
}

export interface ExpenseApprovalSettings {
  singleApproverLimit: number | null;
  maxClaimAmount: number | null;
  secondApproverIds: string[];
  approverLimits: Array<{ userId?: string; roleId?: string; maxAmount: number }>;
}

export type GeneralLedgerRow = { entryId: string; number: string; date: string; memo: string; description: string | null; sourceType: string; sourceId: string | null; link: string | null; currency: string; debit: number; credit: number; balance: number };
export type GeneralLedger = {
  accounts: Array<{ _id: string; code: string; name: string; type: string }>;
  account: { _id: string; code: string; name: string; type: string; normal: 'debit' | 'credit' } | null;
  from: string;
  to: string;
  baseCurrency: string | null;
  opening: number;
  rows: GeneralLedgerRow[];
  totalDebit: number;
  totalCredit: number;
  closing: number;
  warnings: string[];
  truncated: boolean;
};

export const accountsApi = {
  dashboard: (token: string) => api.get('/accounts/dashboard', token),
  /** General ledger of one account from the journal (AUT-165). */
  ledger: (token: string, params: { accountId?: string; from?: string; to?: string } = {}) => api.get<GeneralLedger>(`/accounts/ledger?${new URLSearchParams(Object.entries(params).filter(([, v]) => v) as Array<[string, string]>).toString()}`, token),
  ledgerCsv: (params: { accountId: string; from?: string; to?: string }, token: string) =>
    downloadProtectedFile(`/accounts/ledger?${new URLSearchParams({ ...(Object.fromEntries(Object.entries(params).filter(([, v]) => v)) as Record<string, string>), format: 'csv' }).toString()}`, token, 'ledger.csv'),
  listInvoices: (token: string, params?: { status?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<BillingInvoice[]>(`/accounts/invoices${q}`, token);
  },
  postInvoice: (id: string, token: string) => api.patch(`/accounts/invoices/${id}/post`, {}, token),
  listExpenses: (token: string, params?: { status?: string; category?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<AccountExpense[]>(`/accounts/expenses${q}`, token);
  },
  createExpense: (data: Record<string, unknown>, token: string) => api.post<AccountExpense>('/accounts/expenses', data, token),
  updateExpense: (id: string, data: Record<string, unknown>, token: string) => api.patch<AccountExpense>(`/accounts/expenses/${id}`, data, token),
  removeExpense: (id: string, token: string) => api.delete(`/accounts/expenses/${id}`, token),
  voidExpense: (id: string, reason: string, token: string) => api.post<AccountExpense>(`/accounts/expenses/${id}/void`, { reason }, token),
  transitionExpense: (id: string, status: string, token: string) =>
    api.patch<AccountExpense & { awaitingSecondApproval?: boolean }>(`/accounts/expenses/${id}/status`, { status }, token),
  expenseApprovalSettings: (token: string) => api.get<ExpenseApprovalSettings>('/accounts/expenses/approval-settings', token),
  updateExpenseApprovalSettings: (data: Partial<ExpenseApprovalSettings>, token: string) =>
    api.put<ExpenseApprovalSettings>('/accounts/expenses/approval-settings', data, token),
  listExpenseApprovers: (token: string) => api.get<ProcurementApprover[]>('/accounts/expenses/approvers', token),
};

// ── Approvals (shared approval engine) ─────────────────────────────────────────

export type ApprovalRecordType = 'invoice' | 'quote' | 'purchase_order' | 'expense' | 'leave' | 'payroll' | 'offer' | 'hiring_request' | 'comp_off' | 'overtime' | 'job_change_role' | 'commission' | 'automation' | 'contract' | 'bill' | 'loan' | 'settlement' | 'attendance_request' | 'detail_change' | 'vendor' | 'change' | 'device_request' | 'license_renewal';
export type ApproverKind = 'manager' | 'role' | 'users' | 'permission' | 'discount_limit';
type PersonRef = string | { _id: string; name?: string; email?: string };

export interface ApprovalPolicyStep {
  name: string;
  kind: ApproverKind;
  level?: number;
  roleId?: string;
  userIds?: string[];
  permission?: string;
  aboveAmount: number | null;
  /** Only for records of these kinds (contract kinds), empty = every kind (AUT-302). */
  kinds?: string[];
}

export interface ApprovalPolicy {
  recordType: ApprovalRecordType;
  label: string;
  mode: 'decision' | 'gate';
  amountLabel: string;
  enabled: boolean;
  steps: ApprovalPolicyStep[];
  fallbackUserIds: string[];
  updatedAt: string | null;
}

export interface ApprovalRequestStep {
  name: string;
  kind: ApproverKind;
  status: 'waiting' | 'pending' | 'approved' | 'rejected' | 'skipped';
  approverIds: PersonRef[];
  decidedBy?: PersonRef;
  onBehalfOf?: PersonRef;
  decidedAt?: string;
  note?: string;
}

export interface ApprovalHistoryEntry {
  at: string;
  action: 'submitted' | 'approved' | 'rejected' | 'skipped' | 'cancelled' | 'restarted' | 'completed';
  step?: number;
  actorId?: PersonRef;
  onBehalfOf?: PersonRef;
  note?: string;
}

export interface ApprovalRequest {
  _id: string;
  recordType: ApprovalRecordType;
  recordId: string;
  title: string;
  amount: number;
  currency?: string;
  link?: string;
  requestedBy: PersonRef;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  steps: ApprovalRequestStep[];
  currentStep: number;
  history: ApprovalHistoryEntry[];
  completedAt?: string;
  createdAt: string;
  /** Queue rows and detail: set when the viewer acts as someone's delegate. */
  onBehalfOf?: string | null;
  canDecide?: boolean;
  /** Detail of a contract's red-flag approval: each red flag of the review (AUT-304). */
  redFlags?: ApprovalRedFlag[];
}

export interface ApprovalRedFlag {
  ruleTitle: string;
  clause: string;
  page: number | null;
  explanation: string;
  fallback: string;
}

/** Where one record stands in its chain (GET /approvals/record/:type/:id). */
export interface ApprovalRecordStatus {
  chainEnabled: boolean;
  request: null | {
    _id: string;
    status: ApprovalRequest['status'];
    amount: number;
    currency?: string;
    currentStep: number;
    requestedBy: string;
    createdAt: string;
    completedAt?: string;
    steps: Array<{ name: string; status: ApprovalRequestStep['status']; approvers: string[]; decidedBy: string | null; decidedAt: string | null }>;
    canDecide: boolean;
    isMine: boolean;
  };
}

export interface ApprovalDelegation {
  _id: string;
  fromUserId: PersonRef;
  toUserId: PersonRef;
  startsAt: string;
  endsAt: string;
  recordTypes: ApprovalRecordType[];
  note?: string;
  createdBy: string;
}

export const approvalsApi = {
  queue: (token: string) => api.get<ApprovalRequest[]>('/approvals/queue', token),
  requests: (params: { scope: 'mine' | 'decided' | 'all'; status?: string; recordType?: string }, token: string) => {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]);
    return api.get<ApprovalRequest[]>(`/approvals/requests?${q}`, token);
  },
  request: (id: string, token: string) => api.get<ApprovalRequest>(`/approvals/requests/${id}`, token),
  recordStatus: (type: ApprovalRecordType, recordId: string, token: string) =>
    api.get<ApprovalRecordStatus>(`/approvals/record/${type}/${encodeURIComponent(recordId)}`, token),
  decide: (id: string, decision: 'approve' | 'reject', note: string, token: string) =>
    api.post<{ request: ApprovalRequest; outcome: 'pending' | 'approved' | 'rejected' }>(`/approvals/requests/${id}/decision`, { decision, note }, token),
  cancel: (id: string, note: string, token: string) => api.post<ApprovalRequest>(`/approvals/requests/${id}/cancel`, { note }, token),
  delegations: (all: boolean, token: string) => api.get<ApprovalDelegation[]>(`/approvals/delegations${all ? '?all=1' : ''}`, token),
  createDelegation: (data: { fromUserId?: string; toUserId: string; startsAt: string; endsAt: string; recordTypes: ApprovalRecordType[]; note?: string }, token: string) =>
    api.post<ApprovalDelegation>('/approvals/delegations', data, token),
  endDelegation: (id: string, token: string) => api.delete(`/approvals/delegations/${id}`, token),
  people: (token: string) => api.get<ProcurementApprover[]>('/approvals/people', token),
  roles: (token: string) => api.get<Array<{ _id: string; name: string }>>('/approvals/roles', token),
  policies: (token: string) => api.get<ApprovalPolicy[]>('/approvals/policies', token),
  savePolicy: (type: ApprovalRecordType, data: Partial<Pick<ApprovalPolicy, 'enabled' | 'steps' | 'fallbackUserIds'>>, token: string) =>
    api.put<ApprovalPolicy>(`/approvals/policies/${type}`, data, token),
};

// ── Documents ──────────────────────────────────────────────────────────────────
export interface DocumentRecord {
  _id: string;
  title: string;
  kind: string;
  status: string;
  version: number;
  entityType: string;
  entityId?: string;
  accountId?: string | { _id: string; name: string };
  value?: number;
  currency: string;
  tags: string[];
  summary?: string;
  content?: string;
  isTemplate: boolean;
  sentAt?: string;
  signedAt?: string;
  updatedAt?: string;
}

export interface DocumentVersionRecord {
  _id: string;
  version: number;
  title?: string;
  summary?: string;
  content?: string;
  status?: string;
  editedBy?: { _id: string; name: string } | null;
  createdAt: string;
}

export interface DocumentSignatureRequestRecord {
  _id: string;
  version: number;
  status: 'pending' | 'completed' | 'declined' | 'cancelled';
  message?: string;
  createdAt: string;
  expiresAt?: string;
  completedAt?: string;
  signers: Array<{ _id: string; name: string; email: string; signedAt?: string; signatureName?: string; declinedAt?: string; declineReason?: string }>;
}

export interface SigningView {
  title: string;
  content: string;
  message?: string;
  signerName: string;
  status: 'pending' | 'signed' | 'declined' | 'unavailable';
  reason?: string;
  signedAt?: string;
  otherSigners: Array<{ name: string; signed: boolean }>;
}

export const publicSignApi = {
  get: (token: string) => api.get<SigningView>(`/public/sign/${encodeURIComponent(token)}`),
  respond: (token: string, body: { action: 'sign' | 'decline'; signatureName?: string; reason?: string }) =>
    api.post<{ status: string }>(`/public/sign/${encodeURIComponent(token)}`, body),
};

/** A contract as a customer contact sees it on their personal signing link (AUT-295). */
export interface ContractLinkView {
  title: string;
  company: string;
  signerName: string;
  status: 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';
  message?: string;
  document: { url: string; originalName: string; version: number; sha256: string } | null;
  yourTurn: boolean;
  youSigned: string | null;
  signers: Array<{ name: string; side: 'company' | 'customer'; signedAt: string | null }>;
  signedCopyUrl: string | null;
}

export const contractLinkSignApi = {
  get: (token: string) => api.get<ContractLinkView>(`/public/contract-sign/${encodeURIComponent(token)}`),
  sign: (token: string, typedName: string) =>
    api.post<ContractLinkView>(`/public/contract-sign/${encodeURIComponent(token)}`, { action: 'sign', typedName, consent: true }),
  decline: (token: string, reason: string) =>
    api.post<ContractLinkView>(`/public/contract-sign/${encodeURIComponent(token)}`, { action: 'decline', reason }),
};

export const documentsApi = {
  dashboard: (token: string) => api.get('/documents/dashboard', token),
  versions: (id: string, token: string) => api.get<DocumentVersionRecord[]>(`/documents/documents/${id}/versions`, token),
  restoreVersion: (id: string, version: number, token: string) =>
    api.post<DocumentRecord>(`/documents/documents/${id}/versions/${version}/restore`, {}, token),
  signatures: (id: string, token: string) => api.get<DocumentSignatureRequestRecord[]>(`/documents/documents/${id}/signatures`, token),
  requestSignatures: (
    id: string,
    body: { signers: Array<{ name: string; email: string }>; message?: string; expiresInDays?: number },
    token: string
  ) => api.post<DocumentSignatureRequestRecord>(`/documents/documents/${id}/signatures`, body, token),
  list: (token: string, params?: { kind?: string; status?: string; isTemplate?: boolean; accountId?: string; search?: string }) => {
    const p = new URLSearchParams();
    if (params?.kind) p.set('kind', params.kind);
    if (params?.status) p.set('status', params.status);
    if (params?.isTemplate != null) p.set('isTemplate', String(params.isTemplate));
    if (params?.accountId) p.set('accountId', params.accountId);
    if (params?.search) p.set('search', params.search);
    const q = p.toString();
    return api.get<DocumentRecord[]>(`/documents/documents${q ? `?${q}` : ''}`, token);
  },
  create: (data: Record<string, unknown>, token: string) => api.post<DocumentRecord>('/documents/documents', data, token),
  update: (id: string, data: Record<string, unknown>, token: string) => api.patch<DocumentRecord>(`/documents/documents/${id}`, data, token),
  clone: (id: string, data: Record<string, unknown>, token: string) => api.post<DocumentRecord>(`/documents/documents/${id}/clone`, data, token),
  remove: (id: string, token: string) => api.delete(`/documents/documents/${id}`, token),
};

// ── Calendar ───────────────────────────────────────────────────────────────────
export interface CalendarEvent {
  _id: string;
  title: string;
  kind: string;
  start: string;
  end?: string;
  allDay: boolean;
  location?: string;
  meetingUrl?: string;
  accountId?: string | { _id: string; name: string };
  notes?: string;
}

export interface UnifiedCalendarEvent {
  id: string;
  source: string;
  kind: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  editable: boolean;
  link?: string;
  meta?: Record<string, unknown>;
}

export const calendarApi = {
  dashboard: (token: string) => api.get('/calendar/dashboard', token),
  feed: (token: string, params?: { from?: string; to?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<UnifiedCalendarEvent[]>(`/calendar/feed${q}`, token);
  },
  listEvents: (token: string, params?: { kind?: string; from?: string; to?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<CalendarEvent[]>(`/calendar/events${q}`, token);
  },
  createEvent: (data: Record<string, unknown>, token: string) => api.post<CalendarEvent>('/calendar/events', data, token),
  updateEvent: (id: string, data: Record<string, unknown>, token: string) => api.patch<CalendarEvent>(`/calendar/events/${id}`, data, token),
  removeEvent: (id: string, token: string) => api.delete(`/calendar/events/${id}`, token),
};

// ── Global search ──────────────────────────────────────────────────────────────
export interface SearchHit {
  type: string;
  id: string;
  title: string;
  subtitle?: string;
  link: string;
}

export type AiFeature = 'ask' | 'meeting_notes' | 'issue_summary' | 'issue_draft' | 'sprint_retro' | 'ticket_reply' | 'support_answer' | 'support_triage' | 'kb_draft' | 'requirement_plan' | 'status_report' | 'sales_copilot' | 'recruiting_copilot' | 'hr_assistant' | 'finance_capture' | 'release_notes' | 'review_helper' | 'survey_themes' | 'monitor_summary';
export type AiOutcome = 'accepted' | 'edited' | 'dismissed';
/** Comes with every AI text: what it was made from, and what was held back (AUT-111). */
export interface AiNote {
  id: string;
  provider: string;
  model: string;
  used: string[];
  masked: Record<string, number>;
  regionNote: string;
}
export interface AiStatus {
  enabled: boolean;
  provider: string | null;
  model: string | null;
  regionNote: string;
  /** null = this person can use it, else why not. */
  features: Record<AiFeature, string | null>;
}
export interface AiSettings {
  enabled: boolean;
  provider: string | null;
  model: string;
  apiKeyLast4: string | null;
  regionNote: string;
  monthlyTokens: number | null;
  warnPercent: number;
  extraFields: string[];
  logBodies: boolean;
  keepDays: number;
  active: { provider: string; model: string } | null;
  serverProvider: { provider: string; model: string } | null;
  providers: Array<{ id: string; onServer: boolean; defaultModel: string }>;
  used: number;
  neverSent: string[];
  features: Array<{ key: AiFeature; label: string; description: string; sends: string; enabled: boolean; monthlyTokens: number | null; used: number }>;
}
export interface AiUsage {
  months: Array<{ month: string; tokens: number }>;
  features: Array<{ label: string; calls: number; tokens: number }>;
  people: Array<{ label: string; calls: number; tokens: number }>;
}
export interface AiActivityRow {
  id: string;
  at: string;
  person: string;
  feature: string;
  records: Array<{ type: string; title: string | null; link: string | null }>;
  provider: string;
  model: string;
  ownKey: boolean;
  tokensIn: number;
  tokensOut: number;
  masked: Record<string, number>;
  status: 'running' | 'done' | 'failed';
  error: string | null;
  outcome: AiOutcome | null;
  hasBody: boolean;
}
export interface AiActivityPage { total: number; page: number; pages: number; rows: AiActivityRow[] }

export interface SimilarIssue {
  _id: string;
  key?: string;
  title: string;
  status: string;
  score: number;
}

export interface AiIssueDraft {
  title: string;
  description: string;
  type: string;
  priority: string;
  labels: string[];
  checklist: string[];
  ai: AiNote;
}

export const aiApi = {
  settings: (token: string) => api.get<AiSettings>('/ai/settings', token),
  saveSettings: (body: Record<string, unknown>, token: string) => api.put<AiSettings>('/ai/settings', body, token),
  usage: (token: string) => api.get<AiUsage>('/ai/usage', token),
  activity: (query: Record<string, string>, token: string) => api.get<AiActivityPage>(`/ai/activity?${new URLSearchParams(query)}`, token),
  activityBody: (id: string, token: string) => api.get<{ prompt: string; reply: string }>(`/ai/activity/${id}`, token),
  outcome: (id: string, outcome: AiOutcome, token: string) => api.post<void>(`/ai/activity/${id}/outcome`, { outcome }, token),
  status: (token: string) => api.get<AiStatus>('/ai/status', token),
  summarizeIssue: (issueId: string, token: string) =>
    api.post<{ summary: string; ai: AiNote }>(`/ai/issues/${issueId}/summary`, {}, token),
  similarToIssue: (issueId: string, token: string) => api.get<SimilarIssue[]>(`/ai/issues/${issueId}/similar`, token),
  similarToText: (projectId: string, text: string, token: string) =>
    api.post<SimilarIssue[]>('/ai/issues/similar', { projectId, text }, token),
  draftIssue: (projectId: string, text: string, token: string) =>
    api.post<AiIssueDraft>('/ai/issues/draft', { projectId, text }, token),
  sprintRetro: (sprintId: string, token: string) =>
    api.post<{ retro: string; stats: Record<string, number>; ai: AiNote }>(`/ai/sprints/${sprintId}/retro`, {}, token),
  suggestTicketReply: (ticketId: string, token: string) =>
    api.post<{ reply: string; articles: Array<{ _id: string; title: string }>; ai: AiNote }>(`/ai/tickets/${ticketId}/suggest-reply`, {}, token),
};

/** Sales copilot (AUT-114): learned lead score, deal risks, next best action and writing help. */
export interface LeadScoreReason { factor: string; value: string; direction: 'up' | 'down'; text: string; won: number; n: number }
export interface LeadScoreExplained {
  score: number;
  source: 'learned' | 'rules';
  baseRate: number | null;
  reasons: LeadScoreReason[];
  closed: number;
  needed: number;
  trainedAt: string | null;
}
export interface DealRisk { key: string; severity: 'high' | 'medium'; text: string; fix: string }
export interface DealAction { key: string; label: string; why: string; followUp: { type: string; subject: string; dueInDays: number } }
export interface DealCopilot { risks: DealRisk[]; actions: DealAction[]; lastContactDays: number | null }
export interface DealNotesUpdate {
  summary: string;
  fields: { probability?: number; expectedCloseDate?: string; value?: number; competitorNotes?: string };
  nextSteps: Array<{ type: string; subject: string; dueInDays: number }>;
  ai: AiNote;
}
export interface ProposalLine { description: string; category?: string; skill: string; hours: number; billingType: 'fixed' | 'hourly' | 'milestone' }
export interface ProposalDraft {
  title: string;
  scope: string;
  timeline: Array<{ phase: string; weeks: number }>;
  lineItems: ProposalLine[];
  assumptions: string[];
  basedOn: Array<{ id: string; title: string }>;
  ai: AiNote;
}
export interface CopilotStatus {
  score: { source: 'learned' | 'rules'; closed: number; won: number; needed: number; trainedAt: string | null; quality: { auc: number | null; bands: Array<{ band: string; from: number; to: number; leads: number; won: number; winRate: number | null }> } | null };
  actions: Array<{ key: string; shown: number; accepted: number; acceptRate: number | null }>;
}
export const salesCopilotApi = {
  leadScore: (leadId: string, token: string) => api.get<LeadScoreExplained>(`/crm/leads/${leadId}/score`, token),
  status: (token: string) => api.get<CopilotStatus>('/crm/copilot/status', token),
  retrain: (token: string) => api.post<{ closed: number; won: number; usable: boolean; rescored: number }>('/crm/copilot/retrain', {}, token),
  deal: (dealId: string, token: string) => api.get<DealCopilot>(`/crm/deals/${dealId}/copilot`, token),
  takeAction: (dealId: string, key: string, token: string) => api.post<CrmActivity>(`/crm/deals/${dealId}/copilot/actions/${encodeURIComponent(key)}`, {}, token),
  email: (dealId: string, purpose: string, token: string) => api.post<{ subject: string; body: string; ai: AiNote }>(`/crm/deals/${dealId}/copilot/email`, { purpose }, token),
  notes: (dealId: string, notes: string, token: string) => api.post<DealNotesUpdate>(`/crm/deals/${dealId}/copilot/notes`, { notes }, token),
  proposal: (dealId: string, notes: string, token: string) => api.post<ProposalDraft>(`/crm/deals/${dealId}/copilot/proposal`, { notes }, token),
  proposalToQuote: (dealId: string, draft: Omit<ProposalDraft, 'ai' | 'basedOn'>, token: string) => api.post<{ _id: string }>(`/crm/deals/${dealId}/copilot/proposal/quote`, draft, token),
};

/** Recruiting copilot (AUT-115): suggestions only, never a decision. */
export interface JobDescriptionDraft { title: string; summary: string; responsibilities: string[]; mustHave: string[]; niceToHave: string[]; description: string; ai: AiNote }
export type CvMatchStatus = 'met' | 'partly' | 'unclear' | 'missing';
export interface CvMatchItem { skill: string; status: CvMatchStatus; evidence: Array<{ quote: string; from: number; to: number }>; note?: string }
export interface CvMatch { summary: string; mustHave: CvMatchItem[]; niceToHave: CvMatchItem[]; at?: string }
export interface KitQuestion { skill: string; question: string; goodAnswer: string }
export type InterviewRecommendation = 'strong_yes' | 'yes' | 'no' | 'strong_no';
export interface FeedbackForm { strengths: string[]; concerns: string[]; recommendation: InterviewRecommendation | null; rating: number | null; feedback: string }
export interface RecruitingAiUse { at: string; kind: string; what: string; by: string; removed: string[]; aiActivityId?: string }
export const recruitingCopilotApi = {
  jobDescription: (hiringRequestId: string, token: string) => api.post<JobDescriptionDraft>(`/hrms/hiring-requests/${hiringRequestId}/ai/job-description`, {}, token),
  cv: (candidateId: string, token: string) => api.get<{ cvText: string }>(`/hrms/candidates/${candidateId}/cv`, token),
  /** Attach a CV file (PDF or .docx, AUT-287): its text fills the CV text when it can be read. */
  attachCv: (candidateId: string, file: File, token: string) => sendCvForm<{ cvFileName: string; cvText: string; textRead: boolean }>(`/hrms/candidates/${candidateId}/cv-file`, {}, file, token),
  openCv: (candidateId: string, token: string) => openProtectedFile(`/hrms/candidates/${candidateId}/cv-file`, token),
  match: (candidateId: string, token: string) => api.post<CvMatch & { removed: string[]; ai: AiNote }>(`/hrms/candidates/${candidateId}/ai/match`, {}, token),
  aiUse: (candidateId: string, token: string) => api.get<RecruitingAiUse[]>(`/hrms/candidates/${candidateId}/ai-use`, token),
  kit: (jobId: string, stage: string, token: string) => api.post<{ stage: string; questions: KitQuestion[]; ai: AiNote }>(`/hrms/jobs/${jobId}/ai/interview-kit`, { stage }, token),
  saveKit: (jobId: string, stage: string, questions: KitQuestion[], token: string) => api.put<Array<{ stage: string; questions: KitQuestion[] }>>(`/hrms/jobs/${jobId}/interview-kits/${encodeURIComponent(stage)}`, { questions }, token),
  feedbackDraft: (candidateId: string, interviewId: string, notes: string, token: string) => api.post<FeedbackForm & { ai: AiNote }>(`/hrms/candidates/${candidateId}/interviews/${interviewId}/ai/feedback`, { notes }, token),
  confirmFeedback: (candidateId: string, interviewId: string, form: FeedbackForm & { aiAssisted: boolean }, token: string) => api.put<unknown>(`/hrms/candidates/${candidateId}/interviews/${interviewId}/feedback`, form, token),
};

/** Ask Atrium (AUT-104). */
export interface AskAnswer {
  text: string;
  columns: string[];
  rows: Array<{ link: string | null; cells: string[] }>;
  sources: Array<{ id: string; label: string; link: string | null; count?: number }>;
  followUps: string[];
  limited: 'blocked' | 'scope' | null;
  unsourced: boolean;
}
export interface AskAction {
  id: string;
  tool: string;
  title: string;
  input: Record<string, unknown>;
  status: 'pending' | 'running' | 'done' | 'failed' | 'dismissed';
  result?: string;
}
export interface AskQuestion {
  id: string;
  question: string;
  status: 'running' | 'done' | 'failed';
  error?: string;
  steps: string[];
  answer: AskAnswer | null;
  /** The answer is kept back because the person lost access since. */
  hidden: boolean;
  actions: AskAction[];
  savedAs: string | null;
  askedAt: string;
  answeredAt: string | null;
}
export type AskListItem = Pick<AskQuestion, 'id' | 'question' | 'status' | 'savedAs' | 'askedAt'>;
export interface AskConfig {
  enabled: boolean;
  starters: Array<{ module: string; text: string }>;
}
export const askApi = {
  config: (token: string) => api.get<AskConfig>('/ai/ask/config', token),
  list: (token: string) => api.get<{ saved: AskListItem[]; recent: AskListItem[] }>('/ai/ask', token),
  get: (id: string, token: string) => api.get<AskQuestion>(`/ai/ask/${id}`, token),
  ask: (question: string, token: string, followUpTo?: string) => api.post<AskQuestion>('/ai/ask', { question, followUpTo }, token),
  again: (id: string, token: string) => api.post<AskQuestion>(`/ai/ask/${id}/again`, {}, token),
  save: (id: string, savedAs: string | null, token: string) => api.patch<AskQuestion>(`/ai/ask/${id}`, { savedAs }, token),
  remove: (id: string, token: string) => api.delete(`/ai/ask/${id}`, token),
  decide: (id: string, actionId: string, decision: 'confirm' | 'dismiss', token: string) => api.post<AskQuestion>(`/ai/ask/${id}/actions/${actionId}/${decision}`, {}, token),
};

/** Meeting notes turned into work (AUT-108). */
export type MeetingItemKind = 'issue' | 'follow_up' | 'decision' | 'risk' | 'doc' | 'recap';
export interface MeetingItem {
  id: string;
  kind: MeetingItemKind;
  title: string;
  detail: string;
  quote: string;
  confidence: 'high' | 'medium' | 'low';
  personText: string;
  personId: string | null;
  personChoices: Array<{ id: string; name: string }>;
  dueDate: string | null;
  projectId: string | null;
  issueType: string | null;
  priority: string | null;
  sprintId: string | null;
  recordType: 'deal' | 'account' | null;
  recordId: string | null;
  recordTitle: string | null;
  probability: number | null;
  impact: number | null;
  spaceId: string | null;
  duplicates: Array<{ id: string; key?: string; title: string; status: string; score: number }>;
  status: 'proposed' | 'creating' | 'created' | 'failed';
  error: string | null;
  result: { id: string; label: string; link: string } | null;
  blocked: { why: string; access: boolean } | null;
}
export interface MeetingProjectOptions {
  id: string;
  key: string;
  name: string;
  lead: string | null;
  types: string[];
  priorities: string[];
  members: Array<{ id: string; name: string }>;
  sprints: Array<{ id: string; name: string; status: string }>;
  hasCustomer: boolean;
  can: { read: boolean; issue: boolean; risk: boolean; recap: boolean };
}
export interface Meeting {
  id: string;
  title: string;
  date: string;
  kind: 'internal' | 'client' | 'one_to_one';
  context: { type: string; id: string; title: string; link: string } | null;
  attendees: string[];
  createdAt: string;
  canFollowUp: boolean;
  items: MeetingItem[];
  projects: Array<{ id: string; key: string; name: string }>;
  projectDetails: MeetingProjectOptions[];
  spaces: Array<{ id: string; key: string; name: string; canEdit: boolean; projectIds: string[] }>;
}
export type MeetingListItem = Pick<Meeting, 'id' | 'title' | 'date' | 'createdAt'> & { proposed: number; created: number };
export const meetingsApi = {
  list: (token: string) => api.get<MeetingListItem[]>('/ai/meetings', token),
  get: (id: string, token: string) => api.get<Meeting>(`/ai/meetings/${id}`, token),
  propose: (data: { notes: string; date?: string; context?: { type: string; id: string } }, token: string) => api.post<Meeting>('/ai/meetings', data, token),
  project: (projectId: string, token: string) => api.get<MeetingProjectOptions>(`/ai/meetings/projects/${projectId}`, token),
  records: (q: string, token: string) => api.get<Array<{ type: 'deal' | 'account'; id: string; title: string }>>(`/ai/meetings/records?q=${encodeURIComponent(q)}`, token),
  create: (id: string, items: Array<Partial<MeetingItem> & { id: string }>, token: string) => api.post<Meeting>(`/ai/meetings/${id}/create`, { items }, token),
  remove: (id: string, token: string) => api.delete(`/ai/meetings/${id}`, token),
};

export interface ApiTokenRecord {
  _id: string;
  name: string;
  prefix: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  readOnly?: boolean;
  /** Issued to an AI assistant through MCP sign-in rather than created here. */
  oauthClientId?: string;
}

export interface McpAuthorizeRequest {
  clientName: string;
  redirectHost: string;
  workspace: { id: string; name: string } | null;
  error: string | null;
  errorRedirect: string | null;
  expiryChoices: number[];
}

/** OAuth consent for AI assistants connecting over MCP; `params` is the client's authorization request. */
export const mcpOAuthApi = {
  request: (params: Record<string, string>, token: string) =>
    api.get<McpAuthorizeRequest>(`/mcp/oauth/request?${new URLSearchParams(params)}`, token),
  approve: (params: Record<string, string>, decision: { approve: boolean; readOnly?: boolean; expiresInDays?: number }, token: string) =>
    api.post<{ redirect: string }>('/mcp/oauth/approve', { ...params, ...decision }, token),
};

export interface McpDeviceRequest {
  clientName: string;
  userCode: string;
  workspace: { id: string; name: string } | null;
  expiresAt: string;
  expiryChoices: number[];
}

/** Approving a code shown by a command-line tool (OAuth device flow). */
export const mcpDeviceApi = {
  request: (userCode: string, token: string) => api.get<McpDeviceRequest>(`/mcp/oauth/device/request?user_code=${encodeURIComponent(userCode)}`, token),
  approve: (userCode: string, decision: { approve: boolean; readOnly?: boolean; expiresInDays?: number }, token: string) =>
    api.post<{ status: 'approved' | 'denied' }>('/mcp/oauth/device/approve', { user_code: userCode, ...decision }, token),
};

export const apiTokensApi = {
  list: (token: string) => api.get<ApiTokenRecord[]>('/api-tokens', token),
  create: (body: { name: string; expiresInDays: number; readOnly?: boolean }, token: string) =>
    api.post<{ token: string; record: ApiTokenRecord }>('/api-tokens', body, token),
  revoke: (id: string, token: string) => api.delete<{ ok: true }>(`/api-tokens/${id}`, token),
};

export interface PayComponent {
  name: string;
  kind: 'earning' | 'deduction';
  calc: 'fixed' | 'percent_of_ctc' | 'percent_of_basic';
  value: number;
}
/** Statutory deductions and contributions (AUT-59). */
export type StatutoryBasis = 'basic' | 'salary' | 'gross' | 'components';
export type StatutoryCalc = 'percent' | 'fixed' | 'slab' | 'progressive';
export interface StatutorySlab {
  from: number;
  to?: number | null;
  employeeAmount?: number;
  employerAmount?: number;
  employeeRate?: number;
  employerRate?: number;
}
export interface StatutoryRule {
  _id?: string;
  code: string;
  name: string;
  active: boolean;
  basis: StatutoryBasis;
  components: string[];
  calc: StatutoryCalc;
  employeeRate: number;
  employerRate: number;
  employeeAmount: number;
  employerAmount: number;
  slabs: StatutorySlab[];
  wageCap?: number | null;
  applyUpTo?: number | null;
  locations: string[];
  exemptEmployeeIds: Array<string | { _id: string; name: string; employeeCode?: string }>;
  rounding: 'nearest' | 'up' | 'down' | 'none';
  currency?: string;
  payableAccountId?: string | { _id: string; code: string; name: string } | null;
}
export interface StatutoryReport {
  period: string;
  status: string;
  rows: Array<{ code: string; name: string; employeeCode: string; employeeName: string; currency: string; base: number; employee: number; employer: number }>;
  totals: Array<{ code: string; name: string; currency: string; employees: number; base: number; employee: number; employer: number; total: number }>;
}

export interface OvertimeSettings {
  /** Multiplier on a working day, e.g. 1.5. */
  rate: number;
  /** Multiplier on a day off or a holiday. */
  offDayRate: number;
  basis: 'salary' | 'hourly_cost';
  hoursPerDay: number;
  maxMinutesPerDay: number;
  allowCompOff: boolean;
}
export interface PayrollSettings {
  components: PayComponent[];
  workingDaysPerMonth: number;
  overtime?: OvertimeSettings;
  loans?: LoanPolicy;
}
export interface PayrollAdjustment {
  name: string;
  amount: number;
  kind: 'earning' | 'deduction';
}
export interface Payslip {
  employeeId: string;
  name: string;
  employeeCode: string;
  department?: string;
  designation?: string;
  currency: string;
  monthlyCtc: number;
  workingDays: number;
  lopDays: number;
  /** Working days before joining or after leaving that month. */
  daysNotEmployed?: number;
  earnings: Array<{ name: string; amount: number }>;
  deductions: Array<{ name: string; amount: number }>;
  adjustments: PayrollAdjustment[];
  /** Statutory deductions and employer contributions (AUT-59). */
  statutory?: Array<{ ruleId: string; code: string; name: string; base: number; employee: number; employer: number }>;
  employerContributions?: number;
  /** Approved overtime paid in this run (AUT-57). */
  overtime?: Array<{ overtimeId: string; workDate: string; minutes: number; rate: number; hourly: number; amount: number }>;
  /** Advances and loans taken back by this run (AUT-187). */
  loanRecoveries?: Array<{ loanId: string; number: string; amount: number; interest: number }>;
  taxProjection?: TaxProjection;
  /** Approved sales commission in this run; `paid` false when in another currency than the payslip. */
  commissions?: Array<{ entryId: string; name: string; amount: number; currency: string; paid: boolean }>;
  gross: number;
  totalDeductions: number;
  net: number;
}
export interface PayrollRun {
  _id: string;
  period: string;
  status: 'draft' | 'finalized' | 'paid';
  payslips?: Payslip[];
  /** Main currency only, head count included. */
  totals: { currency?: string; gross: number; deductions: number; net: number; employer?: number; employees: number };
  /** Every currency the run pays in; amounts are never added across currencies. */
  totalsByCurrency?: Array<{ currency: string; gross: number; deductions: number; net: number; employer?: number; employees: number }>;
  finalizedAt?: string;
  paidAt?: string;
  /** Who generated or last recalculated the draft; someone else approves it (AUT-43). */
  preparedBy?: string;
  preparedAt?: string;
  /** How the run was paid (AUT-60): the bank files used, or another way. */
  payment?: {
    method: 'bank_file' | 'other';
    files: Array<{ bankFileId: string; fileName: string; sha256: string; currency: string; employees: number; total: number }>;
    note?: string;
    recordedBy?: string;
    recordedAt?: string;
  } | null;
}

/** Employees' bank details for salary payouts (AUT-60). Shown masked; full numbers only on request. */
export type BankRoutingType = 'ifsc' | 'sort_code' | 'aba' | 'bsb' | 'swift' | 'other';
export interface BankDetails {
  accountName: string;
  /** Masked, like ••••4567. */
  accountNumber: string;
  hasIban: boolean;
  routingType: BankRoutingType;
  routingCode: string;
  bankName: string;
  branch: string;
  updatedAt?: string;
  /** Set when the IFSC is not in the bank branch list (AUT-270). */
  warning?: string;
}
export interface BankDetailsFull extends BankDetails {
  iban: string;
}
export interface BankDetailsInput {
  accountName: string;
  accountNumber: string;
  iban?: string;
  routingType: BankRoutingType;
  routingCode: string;
  bankName?: string;
  branch?: string;
}
export interface BankDetailsRow {
  employeeId: string;
  name: string;
  employeeCode: string;
  department?: string;
  status?: string;
  bank: BankDetails | null;
}
export type BankFileField =
  | 'employeeCode' | 'employeeName' | 'email' | 'accountName' | 'accountNumber' | 'iban' | 'routingCode' | 'routingType'
  | 'bankName' | 'branch' | 'amount' | 'currency' | 'period' | 'paymentDate' | 'reference' | 'text';
export interface BankFileFormat {
  _id?: string;
  name: string;
  delimiter: ',' | ';' | '\t' | '|';
  header: boolean;
  columns: Array<{ header: string; field: BankFileField; value?: string }>;
  amountDecimals: number;
  dateFormat: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'YYYYMMDD';
  referenceTemplate: string;
  fileExtension: 'csv' | 'txt';
  builtIn?: boolean;
}
export interface BankFilePreview {
  period: string;
  status: PayrollRun['status'];
  canMake: boolean;
  currency: string;
  currencies: string[];
  ready: Array<{ employeeId: string; name: string; employeeCode: string; net: number; account: string }>;
  missing: Array<{ employeeId: string; name: string; employeeCode: string; net: number }>;
  otherCurrency: Array<{ employeeId: string; name: string; currency: string; net: number }>;
  nothingToPay: Array<{ employeeId: string; name: string }>;
  /** IFSCs not in the bank branch list, or retired (AUT-270); they are still paid. */
  ifscWarnings?: Array<{ employeeId: string; name: string; ifsc: string; retired: boolean; message: string }>;
  total: number;
}
export interface IfscLookup {
  ifsc: string;
  known: boolean | null;
  retired?: boolean;
  bank?: string;
  branch?: string;
  city?: string;
  state?: string;
  neft?: boolean;
  rtgs?: boolean;
  imps?: boolean;
  warning?: string;
}
export interface IfscStatus {
  shipped: { version: string; published: string; codes: number };
  branches: number;
  loadedAt: string | null;
  fileName: string | null;
  version: string | null;
  stale: boolean;
  reminder: string | null;
}
export interface BankFileMade {
  file: { id: string; fileName: string; mimeType: string; content: string };
  summary: { employees: number; total: number; currency: string; excluded: Array<{ name: string; reason: string }>; sha256: string };
}
export interface BankFileRecord {
  _id: string;
  period: string;
  formatName: string;
  fileName: string;
  sha256: string;
  currency: string;
  paymentDate: string;
  employees: number;
  total: number;
  excluded: Array<{ employeeId: string; name: string; reason: string }>;
  createdBy?: { _id: string; name: string } | string;
  createdAt: string;
}

export interface MonitorOnCall {
  enabled: boolean;
  rotationDays: number;
  startsAt: string | null;
  people: Array<{ _id: string; name: string; email?: string }>;
  current: { userId: string; until: string } | null;
}

export const searchApi = {
  query: (q: string, token: string) =>
    api.get<{ query: string; hits: SearchHit[]; groups: Record<string, number> }>(`/search?q=${encodeURIComponent(q)}`, token),
};

export interface AffectedSuggestions {
  assets: Array<{ _id: string; assetTag: string; name: string; category: string }>;
  cis: Array<{ _id: string; ciKey: string; name: string; typeKey: string }>;
  search: { assets: Array<{ _id: string; assetTag: string; name: string; category: string }>; cis: Array<{ _id: string; ciKey: string; name: string; typeKey: string }> };
}

export const serviceApi = {
  dashboard: (token: string) => api.get('/service/dashboard', token),
  listSla: (token: string) => api.get<SlaPolicy[]>('/service/sla', token),
  slaDefaults: (token: string) => api.get<{ targets: Array<{ priority: string; firstResponseMinutes: number; resolutionMinutes: number }> }>('/service/sla/defaults', token),
  createSla: (data: Record<string, unknown>, token: string) => api.post<SlaPolicy>('/service/sla', data, token),
  updateSla: (id: string, data: Record<string, unknown>, token: string) => api.patch<SlaPolicy>(`/service/sla/${id}`, data, token),
  listTickets: (token: string, params?: { status?: string; queue?: string; affectedCiId?: string; affectedAssetId?: string; parentTicketId?: string; incidents?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<ServiceTicket[]>(`/service/tickets${q}`, token);
  },
  affectedSuggestions: (token: string, params: { contactId?: string; search?: string }) => {
    const p = new URLSearchParams();
    if (params.contactId) p.set('contactId', params.contactId);
    if (params.search) p.set('search', params.search);
    return api.get<AffectedSuggestions>(`/service/tickets/affected-suggestions?${p.toString()}`, token);
  },
  getTicket: (id: string, token: string) => api.get<ServiceTicket>(`/service/tickets/${id}`, token),
  /** Customer contacts a ticket can be about. */
  ticketContacts: (token: string) => api.get<Array<{ _id: string; name: string; email?: string }>>('/service/ticket-contacts', token),
  createTicket: (data: Partial<ServiceTicket> & { description?: string }, token: string) => api.post('/service/tickets', data, token),
  updateTicket: (id: string, data: Partial<ServiceTicket> | Record<string, unknown>, token: string) => api.patch(`/service/tickets/${id}`, data, token),
  addComment: (id: string, data: { body: string; internal?: boolean }, token: string) =>
    api.post<ServiceTicket>(`/service/tickets/${id}/comments`, data, token),
  escalate: (id: string, data: { toLevel?: string; reason: string }, token: string) =>
    api.post<ServiceTicket>(`/service/tickets/${id}/escalate`, data, token),
  escalateDefect: (id: string, data: { projectId?: string; issueKey?: string; title?: string; description?: string; reason?: string }, token: string) =>
    api.post<{ ticketId: string; issueId: string; issueKey?: string }>(`/service/tickets/${id}/escalate-defect`, data, token),
  supportLevels: (token: string) =>
    api.get<{ escalation?: { levels: SupportLevel[] } }>('/service/settings', token),
  submitCsat: (id: string, score: number, comment: string | undefined, token: string) =>
    api.post(`/service/tickets/${id}/csat`, { score, comment }, token),
  listKb: (token: string) => api.get<KbArticle[]>('/service/kb', token),
  searchKb: (q: string, token: string) => api.get<KbArticle[]>(`/service/kb/search?q=${encodeURIComponent(q)}`, token),
  csatReport: (days: number, token: string) =>
    api.get<{
      days: number;
      responses: number;
      responseRate: number | null;
      average: number | null;
      csatPercent: number | null;
      distribution: Array<{ score: number; count: number }>;
      byAgent: Array<{ agent: string; count: number; average: number }>;
      recentComments: Array<{ ticketId: string; subject: string; score: number; comment: string; at: string }>;
    }>(`/service/reports/csat?days=${days}`, token),
  createKb: (data: Partial<KbArticle>, token: string) => api.post('/service/kb', data, token),
  updateKb: (id: string, data: Partial<KbArticle>, token: string) => api.patch(`/service/kb/${id}`, data, token),
};

// ── Support autopilot (AUT-112) ────────────────────────────────────────────
export type TriageField = 'priority' | 'queue' | 'project' | 'level';
export interface TriageSuggestion { field: TriageField; value: string; label: string; why: string; state: 'open' | 'auto' | 'accepted' | 'changed' | 'dismissed' }
export interface TicketTriage {
  status: 'running' | 'done' | 'failed';
  error: string | null;
  kind: 'how_to' | 'defect' | 'change' | 'other';
  sentiment: 'calm' | 'worried' | 'angry';
  suggestions: TriageSuggestion[];
  defect: { title: string; description: string } | null;
  duplicates: Array<{ id: string; subject: string; status: string; why: string; sameCustomer: boolean }>;
}
export interface ArticleText { title: string; category: string; problem: string; cause: string; steps: string[] }
export interface ArticleDraft extends ArticleText {
  id: string;
  ticketId: string;
  ticket: string | null;
  status: 'running' | 'waiting' | 'published' | 'dismissed' | 'skipped' | 'failed';
  note: string | null;
  /** Title of a published article that says much the same. */
  similar: string | null;
}
export interface TicketAutopilotView {
  triage: TicketTriage | null;
  article: ArticleDraft | null;
  canWriteArticles: boolean;
  seenAnswer: { answer: string; sources: Array<{ type: 'article' | 'ticket'; id: string; title: string }> } | null;
}
interface DeskPeriod { from: string; to: string; tickets: number; firstResponseMinutes: number | null; csat: number | null; ratings: number }
interface TriageAccuracy { suggested: number; right: number; wrong: number; accuracy: number | null }
export interface AutopilotMetrics {
  days: number;
  answers: { shown: number; solved: number; raised: number; left: number; rate: number | null };
  triage: TriageAccuracy & { tickets: number; fields: Array<TriageAccuracy & { field: TriageField }> };
  articles: { drafted: number; published: number; waiting: number };
  compare: { start: string; before: DeskPeriod; after: DeskPeriod } | null;
}
export const autopilotApi = {
  metrics: (days: number, token: string) => api.get<AutopilotMetrics>(`/service/autopilot/metrics?days=${days}`, token),
  switches: (token: string) => api.get<{ answer: boolean; triage: boolean; article: boolean }>('/service/autopilot/switches', token),
  ticket: (id: string, token: string) => api.get<TicketAutopilotView>(`/service/tickets/${id}/autopilot`, token),
  triage: (id: string, token: string) => api.post<TicketAutopilotView>(`/service/tickets/${id}/triage`, {}, token),
  decide: (id: string, field: TriageField, accept: boolean, token: string) => api.post<TicketAutopilotView>(`/service/tickets/${id}/triage/decide`, { field, accept }, token),
  draftArticle: (id: string, token: string) => api.post<TicketAutopilotView>(`/service/tickets/${id}/article-draft`, {}, token),
  drafts: (token: string) => api.get<ArticleDraft[]>('/service/article-drafts', token),
  publishDraft: (id: string, text: ArticleText, token: string) => api.post<{ articleId: string }>(`/service/article-drafts/${id}/publish`, text, token),
  dismissDraft: (id: string, token: string) => api.post<{ ok: boolean }>(`/service/article-drafts/${id}/dismiss`, {}, token),
};

// ── Customer Portal API ────────────────────────────────────────────────────
export interface PortalKbSuggestion {
  _id: string;
  title: string;
  category?: string;
  excerpt: string;
}

export interface PortalAnswer { id: string; answer: string; sources: Array<{ type: 'article' | 'ticket'; id: string; title: string }>; regionNote: string }

export const portalKbApi = {
  /** An answer to the request being written, or null. `answerId` = the one shown before in the same form. */
  answer: (body: { title: string; description: string; projectId?: string; answerId?: string }, token: string) => api.post<PortalAnswer | null>('/customer/kb/answer', body, token),
  solved: (id: string, token: string) => api.post<{ ok: boolean }>(`/customer/kb/answer/${id}/solved`, {}, token),
  search: (q: string, token: string) => api.get<PortalKbSuggestion[]>(`/customer/kb/search?q=${encodeURIComponent(q)}`, token),
  get: (id: string, token: string) => api.get<{ _id: string; title: string; body: string; category?: string }>(`/customer/kb/${id}`, token),
};

export const portalApi = {
  // Auth
  me: (token: string) => api.get<{ user: AuthUser }>('/customer/auth/me', token),
  /** AUT-247: the name, logo and colour of the company serving this customer. */
  brand: (token: string) =>
    api.get<{ name: string; logoUrl?: string; color: string; supportEmail?: string; requestTypes?: Array<{ key: string; label: string; active: boolean }> }>('/customer/auth/brand', token),
  updateMe: (data: { name?: string; avatarUrl?: string }, token: string) =>
    api.patch<{ user: AuthUser }>('/customer/auth/me', data, token),
  changePassword: (currentPassword: string, newPassword: string, token: string) =>
    api.patch('/customer/auth/change-password', { currentPassword, newPassword }, token),
  forgotPassword: (email: string) =>
    api.post('/customer/auth/forgot-password', { email }),
  resetPassword: (token: string, newPassword: string) =>
    api.post('/customer/auth/reset-password', { token, newPassword }),
  // Two-factor for portal users (AUT-176).
  twoFactorStatus: (token: string) => api.get<TwoFactorStatus>('/customer/auth/2fa', token),
  // Passkeys for portal users (AUT-323); signing in with one uses the shared sign-in routes.
  passkeyOptions: (token: string) => api.post<{ token: string; options: CreationOptions }>('/customer/auth/passkeys/options', {}, token),
  addPasskey: (body: { token: string; name: string; credential: unknown; password?: string; code?: string }, token: string) =>
    api.post<PasskeyInfo>('/customer/auth/passkeys', body, token),
  renamePasskey: (id: string, name: string, token: string) => api.patch<PasskeyInfo>(`/customer/auth/passkeys/${encodeURIComponent(id)}`, { name }, token),
  removePasskey: (id: string, token: string) => api.delete<{ removed: boolean }>(`/customer/auth/passkeys/${encodeURIComponent(id)}`, token),
  twoFactorSetup: (token: string) => api.post<{ secret: string; otpauthUrl: string; qrDataUrl: string }>('/customer/auth/2fa/setup', {}, token),
  twoFactorConfirm: (code: string, token: string) => api.post<{ enabled: boolean; recoveryCodes: string[] }>('/customer/auth/2fa/confirm', { code }, token),
  twoFactorDisable: (code: string, token: string) => api.post<{ enabled: boolean }>('/customer/auth/2fa/disable', { code }, token),
  regenerateRecoveryCodes: (proof: { code?: string; password?: string }, token: string) =>
    api.post<{ recoveryCodes: string[] }>('/customer/auth/2fa/recovery-codes', proof, token),
  setOrganisationTwoFactor: (required: boolean, token: string) =>
    api.patch<{ required: boolean; requiredBy: 'workspace' | 'organisation' | null }>('/customer/auth/organisation/two-factor', { required }, token),

  // Requests
  listRequests: (token: string, params?: { status?: string; projectId?: string }) => {
    const q = params ? '?' + new URLSearchParams(params as Record<string, string>).toString() : '';
    return api.get<{ requests: CustomerRequest[] }>(`/customer/requests${q}`, token);
  },
  getRequest: (id: string, token: string) =>
    api.get<{ request: CustomerRequest }>(`/customer/requests/${id}`, token),
  createRequest: (data: CreateRequestInput, token: string) =>
    api.post<{ request: CustomerRequest }>('/customer/requests', data, token),
  approveRequest: (id: string, note: string | undefined, token: string) =>
    api.post(`/customer/requests/${id}/approve`, { note }, token),
  rejectRequest: (id: string, reason: string, note: string | undefined, token: string) =>
    api.post(`/customer/requests/${id}/reject`, { reason, note }, token),
  addPortalComment: (id: string, body: string, token: string) =>
    api.post<{ comment: PortalComment }>(`/customer/requests/${id}/comments`, { body }, token),

  listTickets: (token: string) =>
    api.get<{ tickets: LinkedServiceTicket[] }>('/customer/tickets', token),
  getTicket: (id: string, token: string) =>
    api.get<{ ticket: LinkedServiceTicket & { description?: string } }>(`/customer/tickets/${id}`, token),
  addTicketComment: (id: string, body: string, token: string) =>
    api.post<{ ticket: LinkedServiceTicket }>(`/customer/tickets/${id}/comments`, { body }, token),

  // Team
  listMembers: (token: string) =>
    api.get<{ members: CustomerMember[] }>('/customer/team', token),
  inviteMember: (data: InviteMemberInput, token: string) =>
    api.post('/customer/team', data, token),
  updateMember: (id: string, data: { roleId?: string; status?: string }, token: string) =>
    api.patch(`/customer/team/${id}`, data, token),
  removeMember: (id: string, token: string) =>
    api.delete(`/customer/team/${id}`, token),

  // Roles
  listRoles: (token: string) =>
    api.get<{ roles: CustomerRole[] }>('/customer/roles', token),
  createRole: (data: { name: string; permissions: string[] }, token: string) =>
    api.post('/customer/roles', data, token),
  updateRole: (id: string, data: { name?: string; permissions?: string[] }, token: string) =>
    api.patch(`/customer/roles/${id}`, data, token),
  deleteRole: (id: string, token: string) =>
    api.delete(`/customer/roles/${id}`, token),

  // Projects
  listProjects: (token: string) =>
    api.get<{ mappings: ProjectMapping[] }>('/customer/projects', token),
};

// ── Admin Customer API ─────────────────────────────────────────────────────
export const adminCustomerApi = {
  listOrgs: (token: string) =>
    api.get<{ orgs: CustomerOrg[] }>('/admin/customer-orgs', token),
  createOrg: (data: CreateOrgInput, token: string) =>
    api.post<{ org: CustomerOrg }>('/admin/customer-orgs', data, token),
  getOrg: (id: string, token: string) =>
    api.get<{ org: CustomerOrg }>(`/admin/customer-orgs/${id}`, token),
  updateOrg: (id: string, data: Partial<CreateOrgInput>, token: string) =>
    api.patch(`/admin/customer-orgs/${id}`, data, token),
  deleteOrg: (id: string, token: string) =>
    api.delete(`/admin/customer-orgs/${id}`, token),

  listProjects: (id: string, token: string) =>
    api.get<{ mappings: ProjectMapping[] }>(`/admin/customer-orgs/${id}/projects`, token),
  addProject: (id: string, data: { projectId: string; allowedRequestTypes?: string[] }, token: string) =>
    api.post(`/admin/customer-orgs/${id}/projects`, data, token),
  removeProject: (id: string, projectId: string, token: string) =>
    api.delete(`/admin/customer-orgs/${id}/projects/${projectId}`, token),

  listOrgRoles: (id: string, token: string) =>
    api.get<{ roles: CustomerRole[] }>(`/admin/customer-orgs/${id}/roles`, token),
  listMembers: (id: string, token: string) =>
    api.get<{ members: CustomerMember[] }>(`/admin/customer-orgs/${id}/members`, token),
  updateMember: (orgId: string, userId: string, data: { roleId?: string; status?: string }, token: string) =>
    api.patch<CustomerMember>(`/admin/customer-orgs/${orgId}/members/${userId}`, data, token),
  updateMemberPermissions: (orgId: string, userId: string, overrides: { granted: string[]; revoked: string[] }, token: string) =>
    api.patch<CustomerMember>(`/admin/customer-orgs/${orgId}/members/${userId}/permissions`, overrides, token),

  listPendingRequests: (token: string) =>
    api.get<{ requests: CustomerRequest[] }>('/customer/requests/pending-tf-approval', token),
  listAllRequests: (token: string, params?: { status?: string; orgId?: string; page?: number; limit?: number }) => {
    const q = params ? '?' + new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]))).toString() : '';
    return api.get<{ requests: CustomerRequest[]; total: number; totalPages: number; page: number }>(`/customer/requests/all-tf${q}`, token);
  },
  getRequest: (id: string, token: string) =>
    api.get<{ request: CustomerRequest }>(`/customer/requests/tf/${id}`, token),
  approveRequest: (id: string, note: string | undefined, token: string, workClassification?: 'billable_change' | 'fix') =>
    api.post(`/customer/requests/${id}/tf-approve`, { note, workClassification }, token),
  rejectRequest: (id: string, reason: string, note: string | undefined, token: string) =>
    api.post(`/customer/requests/${id}/tf-reject`, { reason, note }, token),
};

export interface AdminIntegrationConfigItem {
  id: string;
  label: string;
  enabled: boolean;
  configured: boolean;
  envKeys: string[];
  missingKeys: string[];
  notes?: string;
}

/** The user licence (MAX_USERS); maxUsers null = no limit. Service accounts take no seat. */
export interface UserLicense {
  userCount: number;
  maxUsers: number | null;
  /** This workspace's seats (AUT-349). */
  workspace?: { used: number; limit: number | null } | null;
  plan?: string;
}

export const adminSystemApi = {
  /** Needs taskflow.license.view (AUT-83). */
  getLicense: (token: string) => api.get<UserLicense>('/admin/license', token),
  getIntegrationsConfig: (token: string) =>
    api.get<{ items: AdminIntegrationConfigItem[]; sampleEnvKeys: string[] }>('/admin/integrations-config', token),
};

export interface ResourceAllocation {
  _id: string;
  userId: { _id: string; name: string; email: string } | string;
  /** Empty while the booking is a team reserved from a quotation (AUT-107). */
  projectId?: { _id: string; name: string; key: string } | string | null;
  quoteId?: { _id: string; title?: string } | null;
  /** A reservation lapses after this day. */
  expiresAt?: string | null;
  percent: number;
  startDate: string;
  endDate?: string | null;
  billable: boolean;
  softBooked: boolean;
  roleLabel?: string;
  notes?: string;
  demandId?: { _id: string; title: string; status: string } | string | null;
}

export interface AllocationCheck {
  overlappingCount: number;
  committedPercent: number;
  peakWithSoftPercent: number;
  existingPeakPercent: number;
  overAllocated: boolean;
  softRisk: boolean;
  overAllocationPct: number;
  headroomPercent: number;
  windows: Array<{ start: string; end: string; peakPercent: number }>;
}

export interface ResourceDemand {
  _id: string;
  title: string;
  projectId?: { _id: string; name: string; key: string } | string | null;
  roleLabel?: string;
  hoursNeeded: number;
  periodStart: string;
  periodEnd: string;
  priority: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'partially_filled' | 'filled' | 'cancelled';
  skills: string[];
  notes?: string;
  fulfilledHours?: number;
  remainingHours?: number;
  fillPct?: number;
  allocationCount?: number;
  assignees?: Array<{ allocationId: string; userId: string; name?: string; percent: number; softBooked: boolean }>;
  /** Job opening raised in Recruitment for it (AUT-41). */
  jobId?: string | null;
}

export interface DemandCandidate {
  userId: string;
  name: string;
  email: string;
  department?: string;
  seniority?: string;
  skills: string[];
  matchedSkills: string[];
  missingSkills: string[];
  roleMatch: boolean;
  capacityHoursPerWeek: number;
  peakCommittedPercent: number;
  freeHours: number;
  availableFrom: string | null;
  suggestedPercent: number;
  score: number;
}

export interface ResourceProfileRow {
  userId: string;
  name: string;
  email: string;
  capacityHoursPerWeek: number;
  skills: string[];
  seniority?: string;
  department?: string;
  location?: string;
  availableFrom?: string | null;
  notes?: string;
  profileId?: string | null;
  committedPercent?: number;
  softPercent?: number;
  activeProjects?: Array<{ id: string; name?: string; key?: string; percent: number; softBooked: boolean }>;
  upcomingCount?: number;
}

export interface ResourceOptions {
  users: Array<{ id: string; name: string; email: string; department?: string; skills?: string[] }>;
  projects: Array<{ id: string; name: string; key: string }>;
  demands: Array<{ id: string; title: string; projectId: string | null }>;
  departments: string[];
  settings: ResourceSettingsRow;
}

export interface ResourceConflict {
  id: string;
  severity: 'over' | 'soft_risk' | 'inactive_member';
  userId: string;
  userName: string;
  userEmail?: string;
  start: string;
  end: string;
  days: number;
  peakPercent: number;
  hardPercent: number;
  startsInDays: number;
  allocations: ResourceAllocation[];
}

export interface ResourceConflictReport {
  from: string;
  to: string;
  lookaheadDays: number;
  overAllocationPct: number;
  conflicts: ResourceConflict[];
  count: number;
  overCount: number;
  softRiskCount: number;
  inactiveCount: number;
  peopleAffected: number;
}

export interface ResourceWeekRow {
  weekStart: string;
  capacityHours: number;
  committedHours: number;
  softHours: number;
  overHours: number;
  availableHours: number;
  demandHours: number;
  gapHours: number;
  committedPct: number;
  softPct: number;
}

export interface ResourceSchedule {
  from: string;
  to: string;
  weeks: string[];
  settings: ResourceSettingsRow;
  departments: string[];
  people: Array<{
    userId: string;
    name: string;
    email: string;
    department?: string;
    capacityHoursPerWeek: number;
    weeks: Array<{ weekStart: string; hardPct: number; softPct: number; peakPct: number }>;
    allocations: ResourceAllocation[];
  }>;
  projects: Array<{ projectId: string; name?: string; key?: string; people: number; weeksFte: number[] }>;
}

export interface ResourceSkillRow {
  skill: string;
  people: Array<{ userId: string; name: string; committedPercent: number; available: boolean; department?: string }>;
  demands: Array<{ demandId: string; title: string; remainingHours: number; priority: string }>;
  demandHours: number;
  peopleCount: number;
  availablePeople: number;
  gap: boolean;
}

export type EngagementLevel = 'off' | 'free' | 'partial' | 'busy' | 'over';
export type EngagementHoursSource = 'stage' | 'estimate' | 'points' | 'default' | 'none';

export interface ResourceSettingsRow {
  defaultCapacityHoursPerWeek: number;
  benchThresholdPct: number;
  busyThresholdPct: number;
  overAllocationPct: number;
  forecastHorizonWeeks: number;
  conflictLookaheadDays: number;
  freeingSoonDays: number;
  hoursPerStoryPoint: number | null;
  defaultTaskHours: number | null;
  includePendingStageEstimates: boolean;
  includeLoggedTime: boolean;
  includeCalendarEvents: boolean;
}

export interface EngagementDay {
  date: string;
  kind: 'work' | 'weekend' | 'holiday' | 'leave' | 'half_leave';
  capacityHours: number;
  allocatedPct: number;
  softPct: number;
  taskHours: number;
  /** Portion of taskHours that is overdue work back-filled into spare capacity. */
  overdueHours: number;
  taskCount: number;
  taskPct: number;
  loggedHours: number;
  manualHours: number;
  meetingHours: number;
  meetingCount: number;
  workHours: number;
  workPct: number;
  engagementPct: number;
  level: EngagementLevel;
  note?: string;
}

/** A manually entered block of engagement (support duty, training, pre-sales…). */
export interface EngagementEntryRow {
  _id: string;
  title: string;
  category?: string;
  startDate: string;
  endDate: string;
  mode: 'hours' | 'percent';
  value: number;
  notes?: string;
  project: { id: string; name?: string; key?: string } | null;
}

/** An internal team. People, teams and projects are many-to-many. */
export interface ResourceTeamRow {
  id: string;
  name: string;
  description?: string;
  color?: string;
  lead: { id: string; name?: string } | null;
  members: Array<{ id: string; name?: string; email?: string }>;
  projects: Array<{ id: string; name?: string; key?: string }>;
  updatedAt?: string;
}

export interface EngagementTeamRef {
  id: string;
  name: string;
  color?: string;
}

export interface EngagementPerson {
  userId: string;
  name: string;
  email: string;
  department?: string;
  teams: EngagementTeamRef[];
  capacityHoursPerWeek: number;
  summary: {
    avgEngagement: number;
    peakEngagement: number;
    overbookedDays: number;
    busyDays: number;
    freeDays: number;
    leaveDays: number;
    availableHours: number;
    openTasks: number;
    remainingHours: number;
    noEstimateTasks: number;
    overEstimateTasks: number;
    overdueTasks: number;
    overdueHours: number;
    unplacedHours: number;
    unscheduledTasks: number;
    unscheduledHours: number;
    loggedHours: number;
    manualHours: number;
    meetingHours: number;
    nextAvailable: string | null;
    freeFrom: string | null;
    busyThroughRangeEnd: boolean;
    tasksClearOn: string | null;
    commitmentsEnd: string | null;
    openEndedAllocation: boolean;
  };
  allocations: Array<{
    allocationId: string;
    id: string;
    name?: string;
    key?: string;
    percent: number;
    softBooked: boolean;
    startDate: string;
    endDate: string | null;
    roleLabel?: string;
  }>;
  entries: EngagementEntryRow[];
  tasks: Array<{
    issueId: string;
    key?: string;
    title: string;
    status: string;
    priority?: string;
    project?: { id: string; name?: string; key?: string };
    lane?: string;
    hoursSource: EngagementHoursSource;
    estimateHours: number;
    loggedHours: number;
    remainingHours: number;
    overEstimate: boolean;
    windowStart: string | null;
    windowEnd: string | null;
    windowSource: 'due' | 'sprint' | 'milestone' | 'none';
    schedule: 'scheduled' | 'overdue' | 'unscheduled';
    unplacedHours: number;
  }>;
  days: EngagementDay[];
}

export interface EngagementReport {
  from: string;
  to: string;
  today: string;
  threshold: number;
  busyPct: number;
  overPct?: number;
  weekendDays: number[];
  settings: ResourceSettingsRow;
  summary: {
    people: number;
    avgEngagement: number;
    overbookedPeople: number;
    availableHours: number;
    openTasks: number;
    overdueTasks: number;
    unscheduledTasks: number;
    noEstimateTasks: number;
    loggedHours: number;
    manualHours: number;
    meetingHours: number;
    manualEntries: number;
    hoursSources: Array<{ source: EngagementHoursSource; tasks: number }>;
  };
  team: Array<{
    date: string;
    working: boolean;
    holiday?: string;
    avgEngagement: number;
    available: number;
    overbooked: number;
    onLeave: number;
  }>;
  teams: Array<EngagementTeamRef & { memberIds: string[]; projectIds: string[] }>;
  people: EngagementPerson[];
}

function resourceQs(params?: Record<string, string | number | boolean | null | undefined>) {
  const sp = new URLSearchParams();
  Object.entries(params ?? {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  });
  const q = sp.toString();
  return q ? `?${q}` : '';
}

export type SkillSuggestion = { name: string; inUse: number; standard: boolean };
export type SkillDuplicateGroup = { suggested: string; skills: Array<{ text: string; people: number; requests: number }> };
export const resourcesApi = {
  dashboard: (token: string) => api.get('/resources/dashboard', token),
  /** Skills list (AUT-264): suggestions while typing, likely duplicates and joining them. */
  suggestSkills: (q: string, token: string) => api.get<SkillSuggestion[]>(`/resources/skills/suggest?q=${encodeURIComponent(q)}`, token),
  skillDuplicates: (token: string) => api.get<SkillDuplicateGroup[]>('/resources/skills/duplicates', token),
  joinSkills: (from: string[], into: string, token: string) =>
    api.post<{ joined: { people: number; requests: number }; duplicates: SkillDuplicateGroup[] }>('/resources/skills/join', { from, into }, token),
  options: (token: string) => api.get<ResourceOptions>('/resources/options', token),
  listAllocations: (
    token: string,
    params?: { userId?: string; projectId?: string; demandId?: string; activeOnly?: string; status?: string; from?: string; to?: string }
  ) => api.get<ResourceAllocation[]>(`/resources/allocations${resourceQs(params)}`, token),
  checkAllocation: (
    token: string,
    params: { userId: string; startDate: string; endDate?: string; percent?: number; softBooked?: boolean; excludeId?: string }
  ) => api.get<AllocationCheck>(`/resources/allocations/check${resourceQs(params)}`, token),
  createAllocation: (data: Record<string, unknown>, token: string) =>
    api.post<{ allocation: ResourceAllocation; conflicts: AllocationCheck }>('/resources/allocations', data, token),
  updateAllocation: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<{ allocation: ResourceAllocation; conflicts: AllocationCheck }>(`/resources/allocations/${id}`, data, token),
  deleteAllocation: (id: string, token: string) => api.delete(`/resources/allocations/${id}`, token),
  conflicts: (token: string) => api.get<ResourceConflictReport>('/resources/conflicts', token),
  schedule: (token: string, params?: { from?: string; weeks?: number; projectId?: string; department?: string }) =>
    api.get<ResourceSchedule>(`/resources/schedule${resourceQs(params)}`, token),
  utilization: (token: string, params?: { from?: string; to?: string; department?: string }) =>
    api.get(`/resources/utilization${resourceQs(params)}`, token),
  engagement: (
    token: string,
    params: { from?: string; to?: string; userId?: string; projectId?: string; teamIds?: string; threshold?: string } = {}
  ) => api.get<EngagementReport>(`/resources/engagement${resourceQs(params)}`, token),
  createEngagementEntry: (data: Record<string, unknown>, token: string) => api.post('/resources/engagement/entries', data, token),
  updateEngagementEntry: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch(`/resources/engagement/entries/${id}`, data, token),
  deleteEngagementEntry: (id: string, token: string) => api.delete(`/resources/engagement/entries/${id}`, token),
  listTeams: (token: string, params?: { projectId?: string; userId?: string }) =>
    api.get<ResourceTeamRow[]>(`/resources/teams${resourceQs(params)}`, token),
  createTeam: (data: Record<string, unknown>, token: string) => api.post<ResourceTeamRow>('/resources/teams', data, token),
  updateTeam: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<ResourceTeamRow>(`/resources/teams/${id}`, data, token),
  deleteTeam: (id: string, token: string) => api.delete(`/resources/teams/${id}`, token),
  settings: (token: string) => api.get<ResourceSettingsRow>('/resources/settings', token),
  updateSettings: (data: Partial<ResourceSettingsRow>, token: string) =>
    api.put<ResourceSettingsRow>('/resources/settings', data, token),
  bench: (token: string, params?: { threshold?: number; days?: number }) =>
    api.get(`/resources/bench${resourceQs(params)}`, token),
  skills: (token: string) =>
    api.get<{ skills: ResourceSkillRow[]; summary: { skills: number; gaps: number; peopleWithoutSkills: number; singlePointSkills: number } }>(
      '/resources/skills',
      token
    ),
  forecast: (token: string) => api.get('/resources/forecast', token),
  listDemands: (token: string, status?: string) => api.get<ResourceDemand[]>(`/resources/demands${resourceQs({ status })}`, token),
  createDemand: (data: Record<string, unknown>, token: string) => api.post<ResourceDemand>('/resources/demands', data, token),
  updateDemand: (id: string, data: Record<string, unknown>, token: string) =>
    api.patch<ResourceDemand>(`/resources/demands/${id}`, data, token),
  deleteDemand: (id: string, token: string) => api.delete(`/resources/demands/${id}`, token),
  demandCandidates: (id: string, token: string) =>
    api.get<{ demand: ResourceDemand; period: { from: string; to: string; days: number }; candidates: DemandCandidate[] }>(
      `/resources/demands/${id}/candidates`,
      token
    ),
  openJobForDemand: (id: string, data: Record<string, unknown>, token: string) =>
    api.post<{ _id: string; title: string; openings: number }>(`/resources/demands/${id}/open-job`, data, token),
  fulfilDemand: (id: string, data: Record<string, unknown>, token: string) =>
    api.post<{ allocation: ResourceAllocation; conflicts: AllocationCheck; demand: ResourceDemand }>(
      `/resources/demands/${id}/fulfil`,
      data,
      token
    ),
  listProfiles: (token: string) => api.get<ResourceProfileRow[]>('/resources/profiles', token),
  upsertProfile: (data: Record<string, unknown>, token: string) => api.put('/resources/profiles', data, token),
  bulkUpdateProfiles: (data: Record<string, unknown>, token: string) =>
    api.put<{ updated: number; skipped: number }>('/resources/profiles/bulk', data, token),
};

const monitorQs = (params?: Record<string, string | undefined>) => {
  const sp = new URLSearchParams();
  Object.entries(params ?? {}).forEach(([k, v]) => {
    if (v) sp.set(k, v);
  });
  const s = sp.toString();
  return s ? `?${s}` : '';
};

/** An SLO with where it stands this month (AUT-431). */
export type MonitorSloKind = 'uptime' | 'latency' | 'error_rate';
export interface MonitorSloStatus {
  _id: string;
  projectId: string;
  name: string;
  kind: MonitorSloKind;
  target: number;
  thresholdMs: number | null;
  checkId: string | null;
  appId: string | null;
  enabled: boolean;
  objective: string;
  month: string;
  good: number;
  total: number;
  bad: number;
  value: number | null;
  met: boolean | null;
  budgetLeftPercent: number;
  daily: Array<{ day: string; value: number | null }>;
  downMinutes?: number;
  allowedDowntimeMinutes?: number;
  downtimeLeftMinutes?: number;
  current: boolean;
}
/** Security monitoring for client apps (AUT-434). */
export interface MonitorSecurityFlag {
  _id: string;
  appId: string;
  app: string;
  kind: 'failed_logins_user' | 'failed_logins_ip' | 'new_country' | 'new_ip_range' | 'http_denied_burst';
  key: string;
  userId?: string;
  ip?: string;
  country?: string;
  count: number;
  windowMinutes?: number;
  firstAt: string;
  lastAt: string;
  detail?: string;
  status: 'open' | 'dismissed';
}
export interface MonitorSecurityOverview {
  hours: number;
  defaults: Record<'failedLoginsPerUser' | 'failedLoginsPerIp' | 'deniedPerIp', { count: number; windowMinutes: number }>;
  apps: Array<{ appId: string; app: string; logins: number; failedLogins: number; passwordResets: number; openFlags: number }>;
  flags: MonitorSecurityFlag[];
  topFailingIps: Array<{ appId: string; app: string; ip: string; failures: number; users: number; last: string }>;
}
/** A planned maintenance window (AUT-433). */
export interface MonitorMaintenanceWindow {
  _id: string;
  reason: string;
  startsAt: string;
  endsAt: string;
  repeat: 'none' | 'daily' | 'weekly';
  repeatUntil?: string;
  environmentId?: string;
  appId?: string;
  checkId?: string;
  showOnStatusPage: boolean;
  source: 'ui' | 'api';
  heldAlerts?: number;
  state: 'active' | 'scheduled' | 'ended';
  current: { start: string; end: string } | null;
  next: { start: string; end: string } | null;
}
export interface MonitorUptimeHistory {
  from: string;
  to: string;
  timeZone: string;
  uptimePercent: number | null;
  downMinutes: number;
  days: Array<{ day: string; uptimePercent: number | null; downMinutes: number }>;
  months: Array<{ month: string; uptimePercent: number | null; downMinutes: number }>;
}
export interface MonitorClientUptimeReport {
  client: { _id: string; name: string };
  month: string;
  timeZone: string;
  ended: boolean;
  uptimePercent: number | null;
  downMinutes: number;
  incidentCount: number;
  projects: Array<{ _id: string; name: string }>;
  checks: Array<{ checkId: string; name: string; url: string; project: string; uptimePercent: number | null; checks: number; downMinutes: number; incidents: number }>;
  incidents: Array<{ check: string; startedAt: string; endedAt: string | null; minutes: number; reason: string | null }>;
  slos: Array<{ sloId: string; name: string; project: string; objective: string; target: number; value: number | null; met: boolean | null }>;
  breachedSlos: Array<{ sloId: string; name: string }>;
}

/** Crash-free sessions and users per release and top crashes (AUT-432). */
export interface MonitorMobileHealth {
  range: string;
  sessions: number;
  crashedSessions: number;
  users: number;
  crashedUsers: number;
  crashFreeSessions: number | null;
  crashFreeUsers: number | null;
  releases: Array<{ release: string; sessions: number; crashedSessions: number; users: number; crashedUsers: number; crashFreeSessions: number | null; crashFreeUsers: number | null; lastSeen: string }>;
  topCrashes: Array<{
    fingerprint: string;
    groupId: string | null;
    status: string | null;
    issueKey: string | null;
    message: string;
    type: string;
    kind: string;
    count: number;
    users: number;
    releases: string[];
    lastSeen: string;
    devices: Array<{ label: string; count: number }>;
    osVersions: Array<{ label: string; count: number }>;
  }>;
  byDevice: Array<{ label: string; count: number }>;
  byOs: Array<{ label: string; count: number }>;
}

export const monitorApi = {
  listProjects: (token: string) => api.get<MonitorProjectRecord[]>(`/monitor/projects`, token),
  pmSuggestions: (token: string) =>
    api.get<Array<{ _id: string; name: string; key: string }>>(`/monitor/pm-suggestions`, token),
  getProject: (projectId: string, token: string) =>
    api.get<MonitorProjectRecord>(`/monitor/projects/${projectId}`, token),
  createProject: (body: { name: string; key?: string; sourceProjectId?: string }, token: string) =>
    api.post<MonitorProjectRecord>(`/monitor/projects`, body, token),
  deleteProject: (projectId: string, token: string) =>
    api.delete(`/monitor/projects/${projectId}`, token),
  overview: (projectId: string, token: string) =>
    api.get<Record<string, unknown>>(`/monitor/projects/${projectId}/overview`, token),
  listEnvironments: (projectId: string, token: string) =>
    api.get<MonitorEnvironment[]>(`/monitor/projects/${projectId}/environments`, token),
  createEnvironment: (projectId: string, body: { name: string; slug?: string }, token: string) =>
    api.post(`/monitor/projects/${projectId}/environments`, body, token),
  deleteEnvironment: (projectId: string, id: string, token: string) =>
    api.delete(`/monitor/projects/${projectId}/environments/${id}`, token),
  listApps: (projectId: string, token: string, environmentId?: string) =>
    api.get<MonitorApp[]>(`/monitor/projects/${projectId}/apps${environmentId ? `?environmentId=${environmentId}` : ''}`, token),
  createApp: (projectId: string, body: { name: string; kind?: string; environmentId: string }, token: string) =>
    api.post<MonitorApp & { apiKey?: string }>(`/monitor/projects/${projectId}/apps`, body, token),
  rotateKey: (projectId: string, appId: string, token: string) =>
    api.post<MonitorApp & { apiKey?: string }>(`/monitor/projects/${projectId}/apps/${appId}/rotate-key`, {}, token),
  deleteApp: (projectId: string, appId: string, token: string) =>
    api.delete(`/monitor/projects/${projectId}/apps/${appId}`, token),
  logs: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/logs${monitorQs(params)}`, token),
  errors: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/errors${monitorQs(params)}`, token),
  patchError: (projectId: string, groupId: string, status: string, token: string) =>
    api.patch(`/monitor/projects/${projectId}/errors/${groupId}`, { status }, token),
  updateErrorGroup: (
    projectId: string,
    groupId: string,
    body: { status?: 'open' | 'resolved'; acknowledged?: boolean; assigneeId?: string | null; snoozeMinutes?: number },
    token: string
  ) => api.patch(`/monitor/projects/${projectId}/errors/${groupId}`, body, token),
  getOnCall: (projectId: string, token: string) => api.get<MonitorOnCall>(`/monitor/projects/${projectId}/on-call`, token),
  setOnCall: (
    projectId: string,
    body: { enabled?: boolean; userIds?: string[]; rotationDays?: number; startsAt?: string },
    token: string
  ) => api.put<MonitorOnCall>(`/monitor/projects/${projectId}/on-call`, body, token),
  createIssueFromError: (projectId: string, groupId: string, pmProjectId: string, token: string) =>
    api.post<{ issueId: string; issueKey?: string; projectId: string }>(
      `/monitor/projects/${projectId}/errors/${groupId}/issue`,
      { pmProjectId },
      token
    ),
  liveUsers: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/live-users${monitorQs(params)}`, token),
  transactions: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/transactions${monitorQs(params)}`, token),
  http: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/http${monitorQs(params)}`, token),
  vitals: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/vitals${monitorQs(params)}`, token),
  events: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/events${monitorQs(params)}`, token),
  releases: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/releases${monitorQs(params)}`, token),
  devices: (projectId: string, token: string) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/devices`, token),
  uptime: (projectId: string, token: string) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/uptime`, token),
  createUptime: (projectId: string, body: Record<string, unknown>, token: string) =>
    api.post(`/monitor/projects/${projectId}/uptime`, body, token),
  deleteUptime: (projectId: string, checkId: string, token: string) =>
    api.delete(`/monitor/projects/${projectId}/uptime/${checkId}`, token),
  /** Failed attempts in a row before a check counts as down, 1 to 5 (AUT-441). */
  updateUptime: (projectId: string, checkId: string, body: { confirmAttempts?: number; enabled?: boolean }, token: string) =>
    api.patch(`/monitor/projects/${projectId}/uptime/${checkId}`, body, token),
  uptimeSamples: (projectId: string, token: string, checkId?: string) =>
    api.get<unknown[]>(`/monitor/projects/${projectId}/uptime-samples${checkId ? `?checkId=${checkId}` : ''}`, token),
  listAlerts: (projectId: string, token: string) =>
    api.get<MonitorAlertRule[]>(`/monitor/projects/${projectId}/alerts`, token),
  createAlert: (projectId: string, body: Record<string, unknown>, token: string) =>
    api.post<MonitorAlertRule>(`/monitor/projects/${projectId}/alerts`, body, token),
  updateAlert: (projectId: string, alertId: string, body: Record<string, unknown>, token: string) =>
    api.patch<MonitorAlertRule>(`/monitor/projects/${projectId}/alerts/${alertId}`, body, token),
  deleteAlert: (projectId: string, alertId: string, token: string) =>
    api.delete(`/monitor/projects/${projectId}/alerts/${alertId}`, token),
  testAlert: (projectId: string, alertId: string, token: string) =>
    api.post(`/monitor/projects/${projectId}/alerts/${alertId}/test`, {}, token),
  alertDeliveries: (projectId: string, token: string, ruleId?: string) =>
    api.get<MonitorAlertDelivery[]>(
      `/monitor/projects/${projectId}/alert-deliveries${ruleId ? `?ruleId=${ruleId}` : ''}`,
      token
    ),
  heartbeats: (projectId: string, token: string) => api.get<MonitorHeartbeat[]>(`/monitor/projects/${projectId}/heartbeats`, token),
  createHeartbeat: (projectId: string, body: MonitorHeartbeatInput, token: string) =>
    api.post<MonitorHeartbeat>(`/monitor/projects/${projectId}/heartbeats`, body, token),
  updateHeartbeat: (projectId: string, id: string, body: Partial<MonitorHeartbeatInput> & { rotateToken?: boolean }, token: string) =>
    api.patch<MonitorHeartbeat>(`/monitor/projects/${projectId}/heartbeats/${id}`, body, token),
  deleteHeartbeat: (projectId: string, id: string, token: string) => api.delete(`/monitor/projects/${projectId}/heartbeats/${id}`, token),
  heartbeatPings: (projectId: string, id: string, token: string) =>
    api.get<MonitorHeartbeatPing[]>(`/monitor/projects/${projectId}/heartbeats/${id}/pings`, token),
  transactionSummary: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<MonitorEndpointStat[]>(`/monitor/projects/${projectId}/transactions-summary${monitorQs(params)}`, token),
  transaction: (projectId: string, id: string, token: string) => api.get<MonitorTransactionDetail>(`/monitor/projects/${projectId}/transactions/${id}`, token),
  deploys: (projectId: string, token: string) => api.get<{ deploys: MonitorDeploy[]; deployBranches: string[] }>(`/monitor/projects/${projectId}/deploys`, token),
  deploy: (projectId: string, id: string, token: string) =>
    api.get<{ deploy: MonitorDeploy; nextDeployAt: string | null; newGroups: Array<{ _id: string; message: string; type?: string; count: number; firstSeen: string; status: string }> }>(
      `/monitor/projects/${projectId}/deploys/${id}`,
      token
    ),
  deployTimeline: (projectId: string, range: '24h' | '7d', token: string) =>
    api.get<{ range: string; bucketMinutes: number; points: Array<{ at: string; errors: number; avgDurationMs: number | null }>; deploys: Array<MonitorDeploy & { index: number }> }>(
      `/monitor/projects/${projectId}/deploy-timeline?range=${range}`,
      token
    ),
  slos: (projectId: string, token: string, month?: string) =>
    api.get<{ month: string; timeZone: string; slos: MonitorSloStatus[]; defaults: Record<MonitorSloKind, { target: number; thresholdMs?: number }> }>(
      `/monitor/projects/${projectId}/slos${month ? `?month=${encodeURIComponent(month)}` : ''}`,
      token
    ),
  createSlo: (projectId: string, body: Record<string, unknown>, token: string) => api.post<MonitorSloStatus>(`/monitor/projects/${projectId}/slos`, body, token),
  updateSlo: (projectId: string, sloId: string, body: Record<string, unknown>, token: string) =>
    api.patch<MonitorSloStatus>(`/monitor/projects/${projectId}/slos/${sloId}`, body, token),
  deleteSlo: (projectId: string, sloId: string, token: string) => api.delete<{ deleted: boolean }>(`/monitor/projects/${projectId}/slos/${sloId}`, token),
  security: (projectId: string, token: string, params?: Record<string, string | undefined>) => api.get<MonitorSecurityOverview>(`/monitor/projects/${projectId}/security${monitorQs(params)}`, token),
  setSecurityFlag: (projectId: string, flagId: string, status: 'open' | 'dismissed', token: string) =>
    api.patch<{ _id: string; status: string }>(`/monitor/projects/${projectId}/security/flags/${flagId}`, { status }, token),
  maintenance: (projectId: string, token: string) =>
    api.get<{ active: MonitorMaintenanceWindow[]; scheduled: MonitorMaintenanceWindow[]; ended: MonitorMaintenanceWindow[] }>(`/monitor/projects/${projectId}/maintenance`, token),
  createMaintenance: (projectId: string, body: Record<string, unknown>, token: string) => api.post<MonitorMaintenanceWindow>(`/monitor/projects/${projectId}/maintenance`, body, token),
  updateMaintenance: (projectId: string, id: string, body: Record<string, unknown>, token: string) =>
    api.put<MonitorMaintenanceWindow>(`/monitor/projects/${projectId}/maintenance/${id}`, body, token),
  endMaintenance: (projectId: string, id: string, token: string) => api.post<{ ok: boolean }>(`/monitor/projects/${projectId}/maintenance/${id}/end`, {}, token),
  deleteMaintenance: (projectId: string, id: string, token: string) => api.delete<{ ok: boolean }>(`/monitor/projects/${projectId}/maintenance/${id}`, token),
  uptimeHistory: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<MonitorUptimeHistory>(`/monitor/projects/${projectId}/uptime-history${monitorQs(params)}`, token),
  uptimeReportClients: (token: string) => api.get<Array<{ _id: string; name: string }>>(`/monitor/uptime-reports/clients`, token),
  clientUptimeReport: (accountId: string, month: string, token: string) =>
    api.get<MonitorClientUptimeReport>(`/monitor/uptime-reports/clients/${accountId}?month=${encodeURIComponent(month)}`, token),
  downloadClientUptimeReport: (accountId: string, month: string, token: string) =>
    downloadProtectedFile(`/monitor/uptime-reports/clients/${accountId}?month=${encodeURIComponent(month)}&format=pdf`, token, `uptime-report-${month}.pdf`),
  emailClientUptimeReport: (accountId: string, body: { to: string[]; month: string; message?: string }, token: string) =>
    api.post<{ sent: number; to: string[]; month: string }>(`/monitor/uptime-reports/clients/${accountId}/email`, body, token),
  mobileHealth: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<MonitorMobileHealth>(`/monitor/projects/${projectId}/mobile-health${monitorQs(params)}`, token),
  setDeployBranches: (projectId: string, branches: string[], token: string) =>
    api.put<{ branches: string[] }>(`/monitor/projects/${projectId}/deploy-settings`, { branches }, token),
  aiSummaryAvailable: (projectId: string, token: string) => api.get<{ available: boolean }>(`/monitor/projects/${projectId}/ai-summary-available`, token),
  summarizeError: (projectId: string, groupId: string, token: string) =>
    api.post<{ summary: MonitorRootCause; markdown: string; ai: AiNote }>(`/monitor/projects/${projectId}/errors/${groupId}/summarize`, {}, token),
  summaryToTicket: (projectId: string, groupId: string, token: string) =>
    api.post<{ ok: boolean; issueKey?: string }>(`/monitor/projects/${projectId}/errors/${groupId}/summary-to-ticket`, {}, token),
  createPostmortem: (body: Record<string, unknown>, token: string) => api.post<{ _id: string }>(`/monitor/postmortems`, body, token),
  pagePerformance: (projectId: string, token: string, params?: Record<string, string | undefined>) =>
    api.get<MonitorPagePerformance>(`/monitor/projects/${projectId}/pages${monitorQs(params)}`, token),
  servers: (projectId: string, token: string) => api.get<MonitorServer[]>(`/monitor/projects/${projectId}/servers`, token),
  serverMetrics: (projectId: string, serverId: string, range: '24h' | '7d', token: string) =>
    api.get<MonitorServerSeries>(`/monitor/projects/${projectId}/servers/${serverId}/metrics?range=${range}`, token),
  deleteServer: (projectId: string, serverId: string, token: string) => api.delete(`/monitor/projects/${projectId}/servers/${serverId}`, token),
  getWhatsappAlerts: (projectId: string, token: string) =>
    api.get<MonitorWhatsappSettings>(`/monitor/projects/${projectId}/whatsapp-alerts`, token),
  setWhatsappAlerts: (projectId: string, body: MonitorWhatsappSettingsInput, token: string) =>
    api.put<MonitorWhatsappSettings>(`/monitor/projects/${projectId}/whatsapp-alerts`, body, token),
  testWhatsappAlerts: (projectId: string, token: string) =>
    api.post<{ sent: number; heldBack: number; failed: number }>(`/monitor/projects/${projectId}/whatsapp-alerts/test`, {}, token),
};

export interface MonitorRootCause {
  likelyCause: string;
  affected: string;
  suggestedFix: string;
  confidence: 'low' | 'medium' | 'high';
  at?: string;
  model?: string;
}

export type MonitorRumVital = 'lcp' | 'inp' | 'cls' | 'ttfb' | 'fcp' | 'load';

export interface MonitorPagePerformance {
  pages: Array<{
    page: string;
    samples: number;
    vitals: Partial<Record<MonitorRumVital, { p75: number; count: number; good: number; needsImprovement: number; poor: number }>>;
  }>;
  filters: { devices: string[]; browsers: string[]; releases: string[] };
  thresholds: Record<MonitorRumVital, [number, number]>;
}

export interface MonitorDeploy {
  _id: string;
  sha: string;
  branch?: string;
  author?: string;
  message?: string;
  environment?: string;
  commitUrl?: string;
  release?: string;
  source?: 'ci' | 'github' | 'manual';
  deployedAt: string;
  newErrors?: number;
  errorsHourBefore?: number;
  errorsPerHourAfter?: number;
}

export interface MonitorSpan {
  op: 'db' | 'http' | 'custom';
  description: string;
  startMs: number;
  durationMs: number;
  status?: string;
}

export interface MonitorEndpointStat {
  name: string;
  count: number;
  p50: number;
  p95: number;
  avg: number;
  errors: number;
  topOp: string | null;
  topOpShare: number | null;
}

export interface MonitorTransactionDetail {
  _id: string;
  name: string;
  durationMs: number;
  status?: string;
  release?: string;
  timestamp: string;
  traceId?: string;
  spans?: MonitorSpan[];
  droppedSpans?: number;
  summary: { byOp: Record<string, number>; slowest?: MonitorSpan; topOp?: string } | null;
}

export interface MonitorServer {
  _id: string;
  host: string;
  os?: string;
  cpus?: number;
  lastSeenAt?: string;
  silentSince?: string | null;
  lastMetrics?: {
    cpuPercent?: number;
    memPercent?: number;
    diskPercent?: number;
    load1?: number;
    disks?: Array<{ mount: string; usedBytes?: number; totalBytes?: number; percent?: number }>;
  };
}

export interface MonitorServerSeries {
  range: '24h' | '7d';
  bucketMinutes: number;
  points: Array<{ at: string; cpu: number | null; cpuMax: number | null; memory: number | null; disk: number | null; load1: number | null }>;
}

export interface MonitorHeartbeatInput {
  name: string;
  schedule: { type: 'interval' | 'cron'; intervalMinutes?: number; cron?: string; timezone?: string };
  graceMinutes?: number;
  enabled?: boolean;
}

export interface MonitorHeartbeat extends MonitorHeartbeatInput {
  _id: string;
  token: string;
  pingPath?: string;
  status: 'new' | 'up' | 'late' | 'failed';
  nextDueAt?: string;
  lastPingAt?: string;
  lastSuccessAt?: string;
  lastFailAt?: string;
  lastDurationMs?: number | null;
  missedRuns?: number;
}

export interface MonitorHeartbeatPing {
  _id: string;
  kind: 'start' | 'success' | 'fail' | 'missed';
  durationMs?: number;
  message?: string;
  timestamp: string;
}

export type MonitorWhatsappEditors = 'alert_managers' | 'project_managers' | 'listed_users';

export interface MonitorWhatsappRecipient {
  _id?: string;
  label: string;
  chatId: string;
  /** +919876543210 for a number, the id for a group. */
  number: string;
  triggers: string[];
  enabled: boolean;
}

export interface MonitorWhatsappSettings {
  enabled: boolean;
  recipients: MonitorWhatsappRecipient[];
  defaultTriggers: string[];
  editors: MonitorWhatsappEditors;
  editorUserIds: string[];
  editorsResolved: Array<{ _id: string; name: string; email?: string }>;
  maxPerHourPerRecipient: number;
  maxPerHourProject: number;
  reportHeldBack: boolean;
  botConnected: boolean;
  availableTriggers: Array<{ id: string; label: string }>;
  canEdit?: boolean;
  updatedAt?: string | null;
}

export interface MonitorWhatsappSettingsInput {
  enabled?: boolean;
  recipients?: Array<{ label?: string; number?: string; chatId?: string; triggers?: string[]; enabled?: boolean }>;
  defaultTriggers?: string[];
  editors?: MonitorWhatsappEditors;
  editorUserIds?: string[];
  maxPerHourPerRecipient?: number;
  maxPerHourProject?: number;
  reportHeldBack?: boolean;
}

export interface MonitorProjectRecord {
  _id: string;
  name: string;
  key: string;
}

export interface MonitorEnvironment {
  _id: string;
  name: string;
  slug: string;
}

export interface MonitorApp {
  _id: string;
  name: string;
  kind: string;
  keyPrefix: string;
  environmentId: string | { _id: string; name: string; slug: string };
  apiKey?: string;
}

export interface MonitorAlertRule {
  _id: string;
  name: string;
  enabled: boolean;
  trigger:
    | 'error_new'
    | 'error_spike'
    | 'log_level'
    | 'http_status'
    | 'transaction_slow'
    | 'vital_threshold'
    | 'uptime_down'
    | 'event_name'
    | 'new_release'
    | 'cert_expiry'
    | 'heartbeat_missed'
    | 'server_metric'
    | 'server_silent'
    | 'anomaly'
    | 'security_failed_logins'
    | 'security_new_location'
    | 'security_http_burst';
  environmentId?: string;
  appId?: string;
  recipients: string[];
  channels?: { email?: boolean; whatsapp?: boolean };
  grouping?: { enabled?: boolean; summaryMinutes?: number; quietMinutes?: number };
  autoTicket?: { enabled?: boolean; minCount?: number; pmProjectId?: string };
  heldBackCount?: number;
  cooldownMinutes: number;
  lastFiredAt?: string;
  lastError?: string;
  fireCount?: number;
  subjectTemplate?: string;
  bodyTemplate?: string;
  conditions?: Record<string, unknown>;
}

export interface MonitorAlertDelivery {
  _id: string;
  ruleId?: string;
  channel?: 'email' | 'whatsapp';
  heldBack?: number;
  stillHappening?: boolean;
  groupedCount?: number;
  trigger?: string;
  subject?: string;
  recipients?: string[];
  summary?: string;
  ok?: boolean;
  error?: string;
  timestamp?: string;
}


// ─── Record graph (/api/links) ────────────────────────────────────────────────

export type RecordType =
  | 'lead'
  | 'deal'
  | 'quote'
  | 'contract'
  | 'account'
  | 'customer'
  | 'project'
  | 'issue'
  | 'invoice'
  | 'ticket'
  | 'employee'
  | 'asset'
  | 'purchase_order'
  | 'ci';

export interface RecordSummary {
  type: RecordType;
  id: string;
  title: string;
  subtitle?: string;
  status?: string;
  link: string;
}

export interface RecordGraphEdge {
  linkId?: string;
  source: 'link' | 'field';
  relation: string;
  direction: 'out' | 'in';
  note?: string;
  record: RecordSummary;
}

export interface RecordGraph {
  record: RecordSummary;
  edges: RecordGraphEdge[];
  hidden: number;
}

export const linksApi = {
  graph: (type: RecordType, id: string, token: string) =>
    api.get<RecordGraph>(`/links/${type}/${encodeURIComponent(id)}`, token),
  types: (token: string) => api.get<{ types: Array<{ type: RecordType; label: string }> }>('/links/types', token),
  search: (type: RecordType, q: string, token: string) =>
    api.get<{ records: RecordSummary[] }>(`/links/search?type=${type}&q=${encodeURIComponent(q)}`, token),
  create: (
    body: { from: { type: RecordType; id: string }; to: { type: RecordType; id: string }; relation?: string; note?: string },
    token: string
  ) => api.post<{ edge: RecordGraphEdge }>('/links', body, token),
  remove: (linkId: string, token: string) => api.delete(`/links/${linkId}`, token),
};

// ─── Customer 360 (/api/customer-360) ─────────────────────────────────────────

export type SlaState = 'ok' | 'at_risk' | 'breached' | 'none';

export interface Customer360 {
  customer: {
    id: string;
    name: string;
    status?: string;
    contactEmail?: string;
    contactPhone?: string;
    since?: string;
    accounts: Array<{ id: string; name: string; type?: string }>;
  };
  health: Array<{ level: 'red' | 'amber'; area: string; text: string }>;
  projects: Array<{ id: string; name: string; key?: string; archived: boolean }>;
  hiddenProjects: number;
  deals: null | {
    summary: { open: number; pipeline: number; won: number };
    items: Array<{ id: string; title: string; status: string; value?: number; currency?: string; stage?: string; expectedCloseDate?: string }>;
  };
  contracts: null | {
    summary: { active: number; activeValue: number };
    slaPolicies: Array<{ id: string; name: string; targets: Array<{ priority: string; firstResponseMinutes: number; resolutionMinutes: number }> }>;
    items: Array<{
      id: string;
      title: string;
      kind?: string;
      status: string;
      value?: number;
      currency?: string;
      endDate?: string;
      renewalDate?: string;
      renewsInDays: number | null;
      slaPolicy?: string;
    }>;
  };
  issues: {
    summary: { open: number; overdue: number };
    items: Array<{
      id: string;
      key?: string;
      title: string;
      status: string;
      priority?: string;
      dueDate?: string;
      overdue: boolean;
      assignee?: string;
      projectId: string;
    }>;
  };
  tickets: null | {
    summary: { open: number };
    sla: { breached: number; atRisk: number; onTrack: number };
    csat: { average: number; responses: number } | null;
    items: Array<{ id: string; subject: string; status: string; priority?: string; sla: SlaState; resolutionDueAt?: string; linkedIssueKey?: string }>;
  };
  invoices: null | {
    summary: { invoiced: number; collected: number; outstanding: number; overdue: number; overdueCount: number; currency?: string };
    items: Array<{ id: string; number: string; status: string; total: number; balance: number; currency?: string; issueDate?: string; dueDate?: string }>;
    payments: Array<{ date: string; invoiceId?: string; invoiceNumber?: string; currency?: string; amount: number }>;
  };
  monitor: null | {
    projects: Array<{
      id: string;
      name: string;
      key: string;
      projectId: string;
      openErrors: number;
      checks: number;
      uptime: 'up' | 'down' | 'unknown';
      downChecks: string[];
      lastCheckedAt: string | null;
    }>;
  };
}

export const customer360Api = {
  get: (id: string, token: string) => api.get<Customer360>(`/customer-360/${encodeURIComponent(id)}`, token),
};

// ─── Employee 360 (/api/employee-360) ─────────────────────────────────────────

export interface Employee360 {
  isSelf: boolean;
  employee: {
    id: string;
    userId: string | null;
    name: string;
    employeeCode: string;
    email?: string;
    phone?: string;
    department?: string;
    designation?: string;
    employmentType?: string;
    status: string;
    joinedDate?: string;
    location?: string;
    manager: { id: string; name: string; designation?: string } | null;
    reports: Array<{ id: string; name: string; designation?: string }>;
  };
  profile: { skills: string[]; seniority?: string; capacityHoursPerWeek: number; availableFrom: string | null };
  flags: Array<{ level: 'red' | 'amber'; area: string; text: string }>;
  work: {
    summary: { open: number; overdue: number; dueSoon: number; doneLast30: number };
    items: Array<{ id: string; key?: string; title: string; status: string; priority?: string; dueDate?: string; overdue: boolean; projectId: string; projectKey?: string }>;
    hiddenProjects: number;
  };
  allocations: null | {
    currentPercent: number;
    items: Array<{
      id: string;
      projectId?: string;
      project?: string;
      projectKey?: string;
      percent: number;
      startDate: string;
      endDate: string | null;
      billable: boolean;
      softBooked: boolean;
      role?: string;
      current: boolean;
    }>;
  };
  timesheet: null | {
    weeks: Array<{ weekStart: string; hours: number; billableHours: number; submission: string | null }>;
    projects: Array<{ projectId?: string; name: string; hours: number }>;
    lastWeek: { loggedHours: number; submitted: boolean };
  };
  leave: null | {
    balanceDays: number;
    takenThisYear: number;
    onLeaveNow: Employee360LeaveItem | null;
    upcoming: Employee360LeaveItem[];
    pending: Employee360LeaveItem[];
    recent: Employee360LeaveItem[];
  };
  attendance: null | {
    days: number;
    counts: Record<string, number>;
    hours: number;
    recent: Array<{ date: string; status: string; hours: number }>;
  };
  payroll: null | {
    payslips: Array<{
      period: string;
      status: string;
      paidAt?: string;
      currency?: string;
      gross?: number;
      deductions?: number;
      net?: number;
      lopDays?: number;
      monthlyCtc?: number;
    }>;
  };
}

export interface Employee360LeaveItem {
  id: string;
  type: string;
  status: string;
  startDate: string;
  endDate: string;
  days: number;
}

export const employee360Api = {
  get: (id: string, token: string) => api.get<Employee360 | null>(`/employee-360/${encodeURIComponent(id)}`, token),
};

/** Company-wide project designation (AUT-23). */
export interface DesignationTemplate {
  _id: string;
  name: string;
  code: string;
  description?: string;
  permissions: string[];
  levels: string[];
  keywords: string[];
  addToNewProjects: boolean;
  active: boolean;
}

export interface DesignationSuggestion {
  templateId: string;
  name: string;
  reason: string;
  designationId: string | null;
}

export const designationTemplatesApi = {
  list: (token: string, activeOnly = false) =>
    api.get<DesignationTemplate[]>(`/project-designation-templates${activeOnly ? '?active=1' : ''}`, token),
};

/** Promotions, transfers, conversions and pay changes (AUT-24). */
export type JobState = {
  designation?: string;
  department?: string;
  level?: string;
  employmentType?: string;
  managerId?: string;
  annualCtc?: number;
  currency?: string;
  /** Only a probation confirmation sets it (probation → active). */
  status?: string;
  roleId?: string | null;
  seniority?: string | null;
};
export interface JobChange {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; designation?: string; level?: string; department?: string };
  kind: 'promotion' | 'transfer' | 'conversion' | 'salary' | 'confirmation' | 'change';
  to: JobState;
  from?: JobState;
  updateProjectDesignations: boolean;
  projectChanges: Array<{ projectId: string; projectName?: string; from?: string; to: string }>;
  effectiveDate: string;
  /** awaiting_role: HR approved it; its role waits for someone who can give it out (AUT-95). */
  status: 'pending' | 'awaiting_role' | 'scheduled' | 'applied' | 'rejected' | 'cancelled' | 'failed';
  reason?: string;
  requestedBy?: { _id: string; name: string } | string;
  decidedBy?: { _id: string; name: string } | string;
  roleDecidedBy?: { _id: string; name: string } | string;
  roleNames?: Record<string, string>;
  decisionNote?: string;
  appliedAt?: string;
  error?: string;
  createdAt: string;
}
export const jobChangesApi = {
  list: (token: string, params: { status?: string; employeeId?: string } = {}) =>
    api.get<JobChange[]>(`/hrms/job-changes?${new URLSearchParams(params as Record<string, string>).toString()}`, token),
  request: (body: Record<string, unknown>, token: string) => api.post<JobChange>('/hrms/job-changes', body, token),
  decide: (id: string, decision: 'approve' | 'reject', note: string, token: string) =>
    api.post<JobChange>(`/hrms/job-changes/${id}/decision`, { decision, note }, token),
  cancel: (id: string, token: string) => api.post<JobChange>(`/hrms/job-changes/${id}/cancel`, {}, token),
  history: (employeeId: string, token: string) =>
    api.get<{
      employee: { name: string; joinedDate: string; status?: string; probationEndDate?: string | null; probationExtensions?: ProbationExtension[]; exitDate?: string; exitReason?: string };
      changes: JobChange[];
      payChanges: PayChange[];
    }>(`/hrms/employees/${employeeId}/history`, token),
  roles: (employeeId: string, token: string) => api.get<Array<{ _id: string; name: string }>>(`/hrms/job-changes/roles?employeeId=${employeeId}`, token),
};

/** One line of salary history (AUT-62); amounts appear only as far as the viewer may see pay. */
export interface PayChange {
  _id: string;
  effectiveDate: string;
  annualCtc?: { from: number | null; to: number | null };
  hourlyCostRate?: { from: number | null; to: number | null };
  currency?: { from: string | null; to: string | null };
  currencyAfter?: string;
  source: 'create' | 'hire' | 'offer' | 'edit' | 'job_change';
  sourceId?: string | null;
  reason?: string;
  by?: { _id: string; name: string } | null;
  createdAt: string;
}

/** Probation (AUT-61): who is on it, and confirming (a job change), extending or ending it. */
export interface ProbationExtension {
  from?: string | null;
  to: string;
  reason: string;
  by?: string;
  at: string;
}
export type ProbationState = 'no_date' | 'on_track' | 'due_soon' | 'overdue';
export interface ProbationRow {
  employeeId: string;
  name: string;
  employeeCode: string;
  designation?: string;
  department?: string;
  manager: { _id: string; name: string } | null;
  joinedDate: string;
  probationEndDate: string | null;
  daysLeft: number | null;
  state: ProbationState;
  extensions: Array<{ from: string | null; to: string | null; reason: string; at: string }>;
  confirmation: { jobChangeId: string; status: string; effectiveDate: string } | null;
}
export type ProbationAction = 'confirm' | 'extend' | 'end';
export interface ProbationActionInput {
  /** confirm */
  effectiveDate?: string;
  note?: string;
  /** extend */
  until?: string;
  /** extend, end */
  reason?: string;
  /** end */
  exitDate?: string;
}
export const probationApi = {
  list: (token: string) => api.get<{ rows: ProbationRow[]; counts: { overdue: number; dueSoon: number; total: number } }>('/hrms/probation', token),
  /** As HR (with the right for that outcome). */
  act: (employeeId: string, action: ProbationAction, body: ProbationActionInput, token: string) =>
    api.post<unknown>(`/hrms/employees/${employeeId}/probation/${action}`, body, token),
  /** As the person's manager, from Me → My team. */
  actAsManager: (employeeId: string, action: ProbationAction, body: ProbationActionInput, token: string) =>
    api.post<unknown>(`/me/hr/team/probation/${employeeId}/${action}`, body, token),
};

/** Employee documents (AUT-63). The file itself is fetched through an authorised route, never by a public URL. */
export type EmployeeDocumentStatus = 'requested' | 'submitted' | 'verified';
export type DocumentExpiry = 'none' | 'valid' | 'expiring' | 'expired';
export interface EmployeeDocument {
  _id: string;
  employeeId: string;
  type: string;
  title?: string;
  number?: string;
  issuedOn?: string | null;
  expiresOn?: string | null;
  status: EmployeeDocumentStatus;
  file: { originalName: string; mimeType: string; size: number } | null;
  note?: string;
  dueOn?: string | null;
  requestedAt?: string | null;
  uploadedAt?: string | null;
  verifiedAt?: string | null;
  rejectedReason?: string;
  sensitive: boolean;
  expiry: DocumentExpiry;
  createdAt: string;
}
export interface OfferLetterRecord {
  _id: string;
  designation?: string;
  annualCtc: number;
  currency: string;
  joiningDate?: string;
  acceptedAt?: string;
  acceptedName?: string;
  letter: string;
}
export interface PolicyAcceptanceRecord {
  _id: string;
  documentId: string;
  title: string;
  version: number;
  acceptedAt: string;
}
export interface EmployeeDocumentsData {
  employee: { _id: string; name: string; employeeCode: string; hasAccount: boolean };
  documents: EmployeeDocument[];
  hiddenSensitive: number;
  offerLetter: OfferLetterRecord | null;
  policies: PolicyAcceptanceRecord[];
  types: string[];
  sensitiveTypes: string[];
  canManage: boolean;
}
export type DocumentListRow = EmployeeDocument & { employee: { _id: string; name: string; employeeCode: string } };
export interface DocumentList {
  rows: DocumentListRow[];
  counts: { expired: number; expiring: number; toVerify: number; requested: number; total: number };
  types: string[];
  canManage: boolean;
}
export type DocumentFields = { type?: string; title?: string; number?: string; issuedOn?: string; expiresOn?: string; note?: string; dueOn?: string };

/** Multipart request (a file plus fields), with the same auth and org headers as `request`. */
async function sendForm<T>(method: string, path: string, fields: Record<string, string | undefined>, file: File | null, token: string): Promise<ApiResponse<T>> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.append(k, v);
  if (file) form.append('file', file);
  const res = await fetch(`${API_BASE}${path}`, { method, headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` }, body: form });
  const json = (await res.json().catch(() => ({}))) as ApiResponse<T>;
  return res.ok ? json : { success: false, status: res.status, message: json.message || res.statusText || 'Request failed' };
}

/** POSTs a form with an optional `cv` file (AUT-287). Without a token it is a public form, like the careers page. */
export async function sendCvForm<T>(path: string, fields: Record<string, string>, file: File | null, token?: string): Promise<ApiResponse<T>> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (file) form.append('cv', file);
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { method: 'POST', headers: token ? { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` } : {}, body: form });
  } catch {
    return { success: false, status: 0, message: NETWORK_ERROR_MESSAGE };
  }
  const json = (await res.json().catch(() => ({}))) as ApiResponse<T>;
  return res.ok ? json : { success: false, status: res.status, message: json.message || res.statusText || 'Request failed' };
}

/** POSTs JSON and returns the file the server answers with as an object URL, e.g. a PDF preview (AUT-251). */
export async function postForFileUrl(path: string, body: unknown, token: string): Promise<{ success: boolean; url?: string; message?: string }> {
  const res = await fetch(`${API_BASE}${path}`, { method: 'POST', headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as ApiResponse;
    return { success: false, message: json.message || res.statusText };
  }
  return { success: true, url: URL.createObjectURL(await res.blob()) };
}

/** Opens a protected file in a new tab (fetched with the token, shown from memory). */
async function openProtectedFile(path: string, token: string): Promise<{ success: boolean; message?: string }> {
  const tab = window.open('', '_blank');
  const res = await fetch(`${API_BASE}${path}`, { headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    tab?.close();
    const json = (await res.json().catch(() => ({}))) as ApiResponse;
    return { success: false, message: json.message || res.statusText };
  }
  const url = URL.createObjectURL(await res.blob());
  if (tab) tab.location.href = url;
  else window.location.assign(url);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { success: true };
}

/** Downloads a protected file (fetched with the token) under the name the server gives it. */
export async function downloadProtectedFile(path: string, token: string, fallbackName: string): Promise<{ success: boolean; message?: string }> {
  const res = await fetch(`${API_BASE}${path}`, { headers: { ...taskflowOrgHeaders(), Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as ApiResponse;
    return { success: false, message: json.message || res.statusText };
  }
  const name = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { success: true };
}

export const employeeDocsApi = {
  list: (token: string, params: { view?: 'attention' | 'all'; type?: string } = {}) =>
    api.get<DocumentList>(`/hrms/documents?${new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][])}`, token),
  forEmployee: (employeeId: string, token: string) => api.get<EmployeeDocumentsData>(`/hrms/employees/${employeeId}/documents`, token),
  add: (employeeId: string, fields: DocumentFields, file: File | null, token: string) =>
    sendForm<EmployeeDocument>('POST', `/hrms/employees/${employeeId}/documents`, fields, file, token),
  request: (employeeId: string, fields: DocumentFields, token: string) => api.post<EmployeeDocument>(`/hrms/employees/${employeeId}/documents/request`, fields, token),
  update: (docId: string, fields: DocumentFields, file: File | null, token: string) => sendForm<EmployeeDocument>('PATCH', `/hrms/documents/${docId}`, fields, file, token),
  review: (docId: string, decision: 'verify' | 'reject', reason: string, token: string) =>
    api.post<EmployeeDocument>(`/hrms/documents/${docId}/review`, { decision, reason }, token),
  remove: (docId: string, token: string) => api.delete<unknown>(`/hrms/documents/${docId}`, token),
  open: (docId: string, token: string) => openProtectedFile(`/hrms/documents/${docId}/file`, token),
  /** Your own (Me). */
  mine: (token: string) => api.get<{ documents: EmployeeDocument[]; offerLetter: OfferLetterRecord | null; policies: PolicyAcceptanceRecord[] }>('/me/hr/documents', token),
  submit: (docId: string, fields: DocumentFields, file: File | null, token: string) => sendForm<EmployeeDocument>('POST', `/me/hr/documents/${docId}/submit`, fields, file, token),
  openMine: (docId: string, token: string) => openProtectedFile(`/me/hr/documents/${docId}/file`, token),
};

/** Training records (AUT-64). */
export type TrainingStatus = 'done' | 'expiring' | 'expired' | 'to_do' | 'due_soon' | 'overdue';
export interface Training {
  _id: string;
  title: string;
  provider?: string;
  description?: string;
  link?: string;
  mandatory: boolean;
  validMonths: number;
  dueDays: number;
  certificateRequired: boolean;
  everyone: boolean;
  teamIds: string[];
  levels: string[];
  departments: string[];
  employeeIds: string[];
  active: boolean;
  createdAt?: string;
}
export type TrainingInput = Partial<Omit<Training, '_id' | 'createdAt'>>;
export interface TrainingCompletion {
  _id: string;
  completedOn: string;
  expiresOn: string | null;
  certificate: { originalName: string; size: number } | null;
  note?: string;
}
export interface TrainingPersonRow {
  employee: { _id: string; name: string; employeeCode?: string; hasAccount?: boolean };
  status: TrainingStatus;
  dueOn: string;
  date: string | null;
  daysLeft: number | null;
  completion: TrainingCompletion | null;
}
export interface TrainingGaps {
  trainings: Array<{ _id: string; title: string; validMonths: number }>;
  rows: Array<{ employee: { _id: string; name: string; employeeCode?: string }; cells: Record<string, { status: TrainingStatus; date: string | null }>; missing: number }>;
}
export interface MyTraining {
  training: Training;
  status: TrainingStatus;
  dueOn: string;
  date: string | null;
  daysLeft: number | null;
  completion: TrainingCompletion | null;
}
export interface TrainingAudienceOptions {
  teams: Array<{ _id: string; name: string }>;
  levels: string[];
  departments: string[];
  employees: Array<{ _id: string; name: string; employeeCode?: string }>;
}

export const trainingApi = {
  list: (token: string) => api.get<{ trainings: Array<Training & { counts: { assigned: number; done: number; missing: number; overdue: number } | null }>; canManage: boolean }>('/hrms/trainings', token),
  options: (token: string) => api.get<TrainingAudienceOptions>('/hrms/trainings/audience-options', token),
  get: (id: string, token: string) => api.get<{ training: Training; people: TrainingPersonRow[]; canManage: boolean }>(`/hrms/trainings/${id}`, token),
  create: (body: TrainingInput, token: string) => api.post<Training>('/hrms/trainings', body, token),
  update: (id: string, body: TrainingInput, token: string) => api.patch<Training>(`/hrms/trainings/${id}`, body, token),
  gaps: (token: string, params: { teamId?: string; department?: string; missingOnly?: boolean } = {}) =>
    api.get<TrainingGaps>(
      `/hrms/trainings/mandatory-gaps?${new URLSearchParams({ ...(params.teamId ? { teamId: params.teamId } : {}), ...(params.department ? { department: params.department } : {}), missingOnly: String(params.missingOnly ?? true) })}`,
      token
    ),
  record: (trainingId: string, fields: { employeeId: string; completedOn?: string; note?: string }, file: File | null, token: string) =>
    sendForm<TrainingCompletion>('POST', `/hrms/trainings/${trainingId}/completions`, fields, file, token),
  remove: (completionId: string, reason: string, token: string) => api.post<unknown>(`/hrms/training-completions/${completionId}/remove`, { reason }, token),
  openCertificate: (completionId: string, token: string) => openProtectedFile(`/hrms/training-completions/${completionId}/certificate`, token),
  /** Your own (Me). */
  mine: (token: string) =>
    api.get<{ trainings: MyTraining[]; history: Array<TrainingCompletion & { training: { _id: string; title: string; provider?: string } }> }>('/me/hr/trainings', token),
  complete: (trainingId: string, fields: { completedOn?: string; note?: string }, file: File | null, token: string) =>
    sendForm<TrainingCompletion>('POST', `/me/hr/trainings/${trainingId}/complete`, fields, file, token),
  openMyCertificate: (completionId: string, token: string) => openProtectedFile(`/me/hr/training-completions/${completionId}/certificate`, token),
};

/** Warnings and grievances (AUT-65). */
export type WarningStatus = 'issued' | 'acknowledged' | 'withdrawn';
export interface HrWarning {
  _id: string;
  employeeId: string;
  employee?: { _id: string; name: string; employeeCode?: string };
  level: string;
  incidentDate: string;
  incident: string;
  letter?: string;
  letterFile: { originalName: string; size: number } | null;
  status: WarningStatus;
  issuedBy: { _id: string; name: string };
  issuedAt: string;
  acknowledgedAt?: string | null;
  employeeComment?: string;
  withdrawnAt?: string | null;
  withdrawnReason?: string;
}
export type GrievanceStatus = 'open' | 'investigating' | 'resolved' | 'closed' | 'withdrawn';
export interface Grievance {
  _id: string;
  subject: string;
  /** Not sent to the raiser's manager. */
  details?: string;
  category?: string;
  confidential: boolean;
  employee: { _id: string; name: string; employeeCode?: string };
  about: Array<{ _id: string; name: string; employeeCode?: string }>;
  status: GrievanceStatus;
  investigator: { _id: string; name: string } | null;
  notes: Array<{ _id: string; at: string; by: { _id: string; name: string }; text: string; internal: boolean }>;
  outcome?: string;
  closedAt?: string | null;
  createdAt: string;
  role: 'raiser' | 'handler' | 'investigator' | 'manager';
}
export interface MyCases {
  warnings: HrWarning[];
  grievances: Grievance[];
  investigating: Grievance[];
  team: { warnings: HrWarning[]; grievances: Grievance[]; people: Array<{ _id: string; name: string; employeeCode?: string }> } | null;
  warningLevels: string[];
  grievanceCategories: string[];
  colleagues: CasePerson[];
}
export type CasePerson = { _id: string; name: string; employeeCode?: string; department?: string };

export const casesApi = {
  warnings: (token: string, params: { employeeId?: string; status?: string } = {}) =>
    api.get<{ rows: HrWarning[]; people: CasePerson[]; warningLevels: string[]; canManage: boolean }>(`/hrms/cases/warnings?${new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][])}`, token),
  issue: (fields: { employeeId: string; level: string; incident: string; incidentDate?: string; letter?: string }, file: File | null, token: string) =>
    sendForm<HrWarning>('POST', '/hrms/cases/warnings', fields, file, token),
  withdraw: (id: string, reason: string, token: string) => api.post<HrWarning>(`/hrms/cases/warnings/${id}/withdraw`, { reason }, token),
  openLetter: (id: string, token: string) => openProtectedFile(`/hrms/cases/warnings/${id}/letter`, token),
  grievances: (token: string, status = '') => api.get<{ rows: Grievance[]; canManage: boolean; categories: string[]; investigators: CasePerson[] }>(`/hrms/cases/grievances${status ? `?status=${status}` : ''}`, token),
  grievance: (id: string, token: string) => api.get<Grievance>(`/hrms/cases/grievances/${id}`, token),
  updateGrievance: (id: string, body: { investigatorUserId?: string | null; note?: string; internal?: boolean; status?: GrievanceStatus; outcome?: string }, token: string) =>
    api.patch<Grievance>(`/hrms/cases/grievances/${id}`, body, token),
  /** Your own (Me). */
  mine: (token: string) => api.get<MyCases>('/me/hr/cases', token),
  acknowledge: (id: string, comment: string, token: string) => api.post<HrWarning>(`/me/hr/cases/warnings/${id}/acknowledge`, { comment }, token),
  openMyLetter: (id: string, token: string) => openProtectedFile(`/me/hr/cases/warnings/${id}/letter`, token),
  raise: (body: { subject: string; details: string; category?: string; confidential?: boolean; aboutEmployeeIds?: string[] }, token: string) =>
    api.post<Grievance>('/me/hr/cases/grievances', body, token),
  withdrawMine: (id: string, token: string) => api.post<Grievance>(`/me/hr/cases/grievances/${id}/withdraw`, {}, token),
};

export type AppUpdateType = 'feature' | 'improvement' | 'fix' | 'security' | 'other';

export interface AppUpdateItem {
  _id?: string;
  updateId: string;
  date: string;
  type: AppUpdateType;
  title: string;
  details: string;
  createdAt?: string;
  updatedAt?: string;
}

export const updatesApi = {
  getUnseen: (token: string) => api.get<AppUpdateItem[]>('/updates/unseen', token),
  list: (token: string) => api.get<AppUpdateItem[]>('/updates', token),
  acknowledge: (updateIds: string[], token: string) =>
    api.post<{ acknowledged: string[] }>('/updates/acknowledge', { updateIds }, token),
};

// ── Sales-to-delivery handover, hiring requests (AUT-41) ─────────────────────

type Ref = { _id: string; name?: string; email?: string } | string | null | undefined;

export interface HandoverItem {
  _id: string;
  title: string;
  required: boolean;
  done: boolean;
  doneBy?: Ref;
  doneAt?: string;
  note?: string;
}

export interface DealHandover {
  _id: string;
  dealId: { _id: string; title: string; value?: number; currency?: string; ownerId?: string; status?: string } | string;
  projectId?: { _id: string; name?: string; key?: string } | string | null;
  status: 'open' | 'submitted' | 'returned' | 'accepted' | 'cancelled';
  items: HandoverItem[];
  notes: string;
  pmUserId?: Ref;
  submittedBy?: Ref;
  submittedAt?: string;
  acceptedBy?: Ref;
  acceptedAt?: string;
  returnedBy?: Ref;
  returnedAt?: string;
  returnNote?: string;
  updatedAt?: string;
  /** On a single handover: the viewer can create its delivery project now (AUT-93). */
  canCreateProject?: boolean;
}

export const handoverApi = {
  forDeal: (dealId: string, token: string) => api.get<DealHandover | null>(`/crm/deals/${dealId}/handover`, token),
  update: (dealId: string, body: Record<string, unknown>, token: string) => api.patch<DealHandover>(`/crm/deals/${dealId}/handover`, body, token),
  submit: (dealId: string, token: string) => api.post<DealHandover>(`/crm/deals/${dealId}/handover/submit`, {}, token),
  list: (token: string, params: { mine?: boolean; status?: string } = {}) =>
    api.get<DealHandover[]>(`/crm/handovers?${new URLSearchParams({ ...(params.mine ? { mine: '1' } : {}), ...(params.status ? { status: params.status } : {}) }).toString()}`, token),
  get: (id: string, token: string) => api.get<DealHandover>(`/crm/handovers/${id}`, token),
  decide: (id: string, decision: 'accept' | 'return', note: string, token: string) => api.post<DealHandover>(`/crm/handovers/${id}/${decision}`, { note }, token),
  createProject: (id: string, body: { name: string; key: string }, token: string) => api.post<DealHandover>(`/crm/handovers/${id}/create-project`, body, token),
  template: (token: string) => api.get<{ items: Array<{ title: string; required: boolean }> }>('/crm/handover-template', token),
  saveTemplate: (items: Array<{ title: string; required: boolean }>, token: string) =>
    api.put<{ items: Array<{ title: string; required: boolean }> }>('/crm/handover-template', { items }, token),
};

export interface HiringRequest {
  _id: string;
  title: string;
  department?: string;
  location?: string;
  employmentType: string;
  level?: string;
  headcount: number;
  budgetMin?: number | null;
  budgetMax?: number | null;
  currency: string;
  targetStartDate?: string | null;
  justification: string;
  /** Skills the hire needs (AUT-115). */
  skills?: string[];
  status: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'opened' | 'cancelled';
  requestedBy: Ref;
  submittedAt?: string;
  decidedBy?: Ref;
  decidedAt?: string;
  decisionNote?: string;
  jobId?: { _id: string; title: string; status: string; openings: number; filled?: number } | string | null;
  demandId?: { _id: string; title: string; status: string } | string | null;
  projectId?: { _id: string; name?: string; key?: string } | string | null;
  createdAt?: string;
}

export interface HiringPlanRow {
  department?: string;
  currency: string;
  requested: number;
  approved: number;
  opened: number;
  hired: number;
  requestedBudget: number;
  approvedBudget: number;
}

export const hiringApi = {
  list: (token: string, params: { status?: string; department?: string; mine?: boolean } = {}) =>
    api.get<HiringRequest[]>(
      `/hrms/hiring-requests?${new URLSearchParams({ ...(params.status ? { status: params.status } : {}), ...(params.department ? { department: params.department } : {}), ...(params.mine ? { mine: '1' } : {}) }).toString()}`,
      token
    ),
  create: (body: Record<string, unknown>, token: string) => api.post<HiringRequest>('/hrms/hiring-requests', body, token),
  update: (id: string, body: Record<string, unknown>, token: string) => api.patch<HiringRequest>(`/hrms/hiring-requests/${id}`, body, token),
  submit: (id: string, token: string) => api.post<HiringRequest>(`/hrms/hiring-requests/${id}/submit`, {}, token),
  decide: (id: string, decision: 'approve' | 'reject', note: string, token: string) => api.post<HiringRequest>(`/hrms/hiring-requests/${id}/${decision}`, { note }, token),
  cancel: (id: string, token: string) => api.post<HiringRequest>(`/hrms/hiring-requests/${id}/cancel`, {}, token),
  openJob: (id: string, token: string, body: { description?: string } = {}) => api.post<{ _id: string; title: string }>(`/hrms/hiring-requests/${id}/open-job`, body, token),
  plan: (token: string, params: { from?: string; to?: string } = {}) =>
    api.get<{ departments: HiringPlanRow[]; totals: HiringPlanRow[] }>(`/hrms/hiring-plan?${new URLSearchParams(params as Record<string, string>).toString()}`, token),
};

// ── Requirements, sign-off and change requests (AUT-44) ───────────────────

type PRef = { _id: string; name?: string; email?: string; key?: string; title?: string; status?: string; type?: string } | string | null | undefined;

export interface RequirementVersion {
  _id: string;
  version: number;
  content: string;
  summary: string;
  changeRequestId?: PRef;
  createdBy?: PRef;
  createdAt: string;
  sentAt?: string | null;
  sentBy?: PRef;
  signOff?: { decision: 'signed' | 'rejected'; by?: { name?: string; email?: string }; note?: string; at: string } | null;
}

export interface Requirement {
  _id: string;
  key: string;
  title: string;
  status: 'draft' | 'awaiting_signoff' | 'signed_off' | 'rejected';
  versions: RequirementVersion[];
  /** Read by the customer too. */
  comments?: Array<{ _id: string; body: string; version: number; userId?: PRef; customer?: { name?: string }; at: string }>;
  createdBy?: PRef;
  updatedAt?: string;
}

// Backlog from a requirement (AUT-113).
export interface PlanCriterion {
  given: string;
  when: string;
  then: string;
  test: { title: string; steps: string; expected: string };
  testCaseId: string | null;
  state: 'new' | 'changed' | 'same';
}
export interface PlanItem {
  id: string;
  kind: 'epic' | 'story';
  action: 'new' | 'change' | 'remove';
  title: string;
  description: string;
  issueType: string | null;
  priority: string | null;
  epicItemId: string | null;
  epicIssueId: string | null;
  criteria: PlanCriterion[];
  droppedTests: string[];
  why: string;
  before: { title: string; criteria: string[] } | null;
  estimate: { minutes: number; low: number; high: number; examples: Array<{ id: string; key: string; title: string; projectId: string; minutes: number }> } | null;
  estimateMinutes: number | null;
  duplicates: Array<{ id: string; key: string; title: string; status: string }>;
  note: string | null;
  issueId: string | null;
  issueKey: string | null;
  status: 'proposed' | 'creating' | 'created' | 'failed';
  error: string | null;
}
export interface RequirementPlanView {
  /** Why this person cannot plan, or null. */
  blocked: string | null;
  signedVersion: number | null;
  plannedVersion: number | null;
  types: string[];
  priorities: string[];
  epics: Array<{ id: string; key: string; title: string }>;
  plan: {
    version: number;
    /** Set when stories existed already: then only the differences are proposed. */
    baseVersion: number | null;
    status: 'running' | 'ready' | 'failed';
    error: string | null;
    createdAt: string;
    items: PlanItem[];
    questions: Array<{ id: string; text: string; sent: boolean }>;
  } | null;
}
export interface RequirementCoverage {
  id: string;
  key: string;
  title: string;
  status: Requirement['status'];
  signedVersion: number | null;
  plannedVersion: number | null;
  stories: Array<{ id: string; key: string; title: string; status: string; version: number; criteria: Array<{ text: string; test: { id: string; title: string; status: string } | null }> }>;
  criteria: number;
  covered: number;
}
const planPath = (projectId: string, id: string) => `/projects/${projectId}/requirements/${id}/plan`;
export const requirementPlanApi = {
  get: (projectId: string, id: string, token: string) => api.get<RequirementPlanView>(planPath(projectId, id), token),
  start: (projectId: string, id: string, token: string) => api.post<RequirementPlanView>(planPath(projectId, id), {}, token),
  discard: (projectId: string, id: string, token: string) => api.delete<{ ok: boolean }>(planPath(projectId, id), token),
  regenerate: (projectId: string, id: string, itemId: string, hint: string, token: string) => api.post<RequirementPlanView>(`${planPath(projectId, id)}/items/${itemId}/regenerate`, { hint }, token),
  create: (projectId: string, id: string, items: Array<Partial<PlanItem> & { id: string }>, token: string) => api.post<RequirementPlanView>(`${planPath(projectId, id)}/create`, { items }, token),
  sendQuestions: (projectId: string, id: string, questions: Array<{ id: string; text: string }>, token: string) => api.post<RequirementPlanView>(`${planPath(projectId, id)}/questions`, { questions }, token),
};

export interface ChangeRequestStep {
  role: 'ba_lead' | 'pm' | 'customer';
  status: 'waiting' | 'pending' | 'approved' | 'rejected';
  userId?: PRef;
  customer?: { name?: string; email?: string };
  note?: string;
  at?: string;
}

export interface ChangeRequest {
  _id: string;
  key: string;
  title: string;
  description: string;
  requirementId?: PRef;
  costImpact: number;
  currency: string;
  scheduleImpactDays: number;
  /** Hours the change adds (negative saves); lands on the draft contract amendment (AUT-297). */
  hoursImpact?: number;
  status: 'draft' | 'pending' | 'approved' | 'rejected' | 'cancelled';
  steps: ChangeRequestStep[];
  linkedIssueIds: Array<{ _id: string; key?: string; title?: string; status?: string; type?: string }>;
  createdBy?: PRef;
  submittedAt?: string;
  decidedAt?: string;
}

export const requirementsApi = {
  settings: (projectId: string, token: string) => api.get<{ baLeadUserId: PRef; projectManager: PRef }>(`/projects/${projectId}/requirements/settings`, token),
  saveSettings: (projectId: string, body: { baLeadUserId: string | null }, token: string) =>
    api.put<{ baLeadUserId: PRef; projectManager: PRef }>(`/projects/${projectId}/requirements/settings`, body, token),
  list: (projectId: string, token: string) => api.get<Requirement[]>(`/projects/${projectId}/requirements`, token),
  get: (projectId: string, id: string, token: string) => api.get<Requirement>(`/projects/${projectId}/requirements/${id}`, token),
  coverage: (projectId: string, token: string) => api.get<RequirementCoverage[]>(`/projects/${projectId}/requirements/coverage`, token),
  comment: (projectId: string, id: string, body: string, token: string) => api.post<Requirement>(`/projects/${projectId}/requirements/${id}/comments`, { body }, token),
  create: (projectId: string, body: Record<string, unknown>, token: string) => api.post<Requirement>(`/projects/${projectId}/requirements`, body, token),
  update: (projectId: string, id: string, body: Record<string, unknown>, token: string) => api.patch<Requirement>(`/projects/${projectId}/requirements/${id}`, body, token),
  newVersion: (projectId: string, id: string, body: Record<string, unknown>, token: string) => api.post<Requirement>(`/projects/${projectId}/requirements/${id}/versions`, body, token),
  send: (projectId: string, id: string, token: string) => api.post<Requirement>(`/projects/${projectId}/requirements/${id}/send`, {}, token),
  changes: (projectId: string, token: string) => api.get<ChangeRequest[]>(`/projects/${projectId}/change-requests`, token),
  createChange: (projectId: string, body: Record<string, unknown>, token: string) => api.post<ChangeRequest>(`/projects/${projectId}/change-requests`, body, token),
  updateChange: (projectId: string, id: string, body: Record<string, unknown>, token: string) => api.patch<ChangeRequest>(`/projects/${projectId}/change-requests/${id}`, body, token),
  changeAction: (projectId: string, id: string, action: 'submit' | 'approve' | 'reject' | 'cancel', token: string, note?: string) =>
    api.post<ChangeRequest>(`/projects/${projectId}/change-requests/${id}/${action}`, note !== undefined ? { note } : {}, token),
  linkIssue: (projectId: string, id: string, body: { issueId?: string; issueKey?: string; title?: string }, token: string) => api.post<ChangeRequest>(`/projects/${projectId}/change-requests/${id}/issues`, body, token),
  unlinkIssue: (projectId: string, id: string, issueId: string, token: string) => api.delete<ChangeRequest>(`/projects/${projectId}/change-requests/${id}/issues/${issueId}`, token),
};

export interface CustomerRequirementView {
  _id: string;
  key: string;
  title: string;
  project: { _id: string; name?: string; key?: string } | string;
  status: Requirement['status'];
  awaitingSignOff: boolean;
  comments: Array<{ id: string; body: string; fromYou: boolean; name: string | null; at: string }>;
  versions: Array<{ version: number; content: string; summary: string; sentAt: string; signOff: { decision: 'signed' | 'rejected'; name?: string; note?: string; at: string } | null }>;
}

export interface CustomerChangeView {
  _id: string;
  key: string;
  title: string;
  description: string;
  project: { _id: string; name?: string; key?: string } | string;
  requirement: { key?: string; title?: string } | null;
  costImpact: number;
  currency: string;
  scheduleImpactDays: number;
  hoursImpact?: number;
  status: ChangeRequest['status'];
  waitingForYou: boolean;
  yourDecision: { status: 'approved' | 'rejected'; name?: string; note?: string; at: string } | null;
}

export const customerRequirementsApi = {
  list: (token: string) => api.get<CustomerRequirementView[]>('/customer/requirements', token),
  signOff: (id: string, body: { decision: 'sign' | 'reject'; name: string; note?: string; version: number }, token: string) =>
    api.post<CustomerRequirementView>(`/customer/requirements/${id}/sign-off`, body, token),
  comment: (id: string, body: string, token: string) => api.post<CustomerRequirementView>(`/customer/requirements/${id}/comments`, { body }, token),
  changes: (token: string) => api.get<CustomerChangeView[]>('/customer/requirements/change-requests', token),
  decideChange: (id: string, body: { decision: 'approve' | 'reject'; note?: string }, token: string) =>
    api.post<CustomerChangeView>(`/customer/requirements/change-requests/${id}/decision`, body, token),
};


// ── Automations (AUT-105) ──────────────────────────────────────────────────────

export type AutomationFieldType = 'text' | 'number' | 'day' | 'person' | 'yesno' | 'list';
export type AutomationOp = 'eq' | 'ne' | 'in' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists';
export interface AutomationCondition { field: string; op: AutomationOp; value?: unknown }
export interface AutomationStep { id?: string; type: string; params: Record<string, unknown> }
export interface AutomationEventDef {
  key: string;
  label: string;
  module: string;
  hint?: string;
  scheduled: boolean;
  hasProject: boolean;
  fields: Array<{ key: string; label: string; type: AutomationFieldType }>;
  actions: string[];
}
export interface AutomationParamDef {
  key: string;
  label: string;
  type: 'text' | 'longtext' | 'number' | 'url' | 'secret' | 'yesno' | 'person' | 'people' | 'project' | 'choice';
  required?: boolean;
  help?: string;
  options?: Array<{ value: string; label: string }> | string;
  default?: unknown;
}
export interface AutomationActionDef { key: string; label: string; group: string; params: AutomationParamDef[] }
export interface AutomationDraft {
  _id?: string;
  name: string;
  description?: string;
  enabled: boolean;
  event: string;
  match: 'all' | 'any';
  conditions: AutomationCondition[];
  actions: AutomationStep[];
  identityId: string | null;
  oncePerRecord: boolean;
  offReason?: string;
  heldThisHour?: number;
}
export interface AutomationRecipe extends Omit<AutomationDraft, 'enabled' | 'identityId'> { key: string; description: string }
export interface AutomationCatalog { events: AutomationEventDef[]; actions: AutomationActionDef[]; recipes: AutomationRecipe[] }
export type AutomationOption = { value: string; label: string; projectId?: string };
export type AutomationOptions = Record<'projects' | 'roles' | 'trainings' | 'checklists' | 'onCall' | 'supportLevels' | 'designations', AutomationOption[]>;
export interface AutomationRow {
  _id: string;
  name: string;
  description?: string;
  enabled: boolean;
  event: string;
  actions: string[];
  runsAs: string | null;
  lastRunAt?: string;
  lastStatus?: string;
  offReason?: string;
  heldThisHour: number;
}
export interface AutomationIdentity {
  _id: string;
  name: string;
  role: { _id: string; name: string } | null;
  enabled: boolean;
  usedBy: number;
  projects: Array<{ projectId: string; name: string; designationId: string | null }>;
}
export type AutomationRunStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';
export interface AutomationRun {
  _id: string;
  automationId: string;
  name: string;
  event: string;
  status: AutomationRunStatus;
  reason?: string;
  createdAt: string;
  finishedAt?: string;
  nextAt?: string | null;
  chained: boolean;
  hidden: boolean;
  title: string | null;
  link: string | null;
  checks: Array<{ text: string; ok: boolean; actual: string }>;
  steps: Array<{ id: string; label: string; status: string; attempts: number; message?: string; link?: string }>;
}
export interface AutomationTestResult {
  title: string;
  matched: boolean;
  checks: Array<{ text: string; ok: boolean; actual: string }>;
  values: Array<{ label: string; value: string }>;
  steps: Array<{ id: string; label: string; text: string; problems: string[] }>;
  problems: string[];
}
export interface AutomationLimits { maxRunsPerHour: number; maxRunsPerAutomationPerHour: number }

export const automationsApi = {
  catalog: (token: string) => api.get<AutomationCatalog>('/automations/catalog', token),
  options: (token: string) => api.get<AutomationOptions>('/automations/options', token),
  list: (token: string) => api.get<AutomationRow[]>('/automations', token),
  get: (id: string, token: string) => api.get<AutomationDraft>(`/automations/${id}`, token),
  save: (data: AutomationDraft & { includePresent?: boolean }, token: string) =>
    data._id ? api.put<AutomationDraft>(`/automations/${data._id}`, data, token) : api.post<AutomationDraft>('/automations', data, token),
  setEnabled: (id: string, enabled: boolean, token: string) => api.post<AutomationDraft>(`/automations/${id}/enabled`, { enabled }, token),
  remove: (id: string, token: string) => api.delete(`/automations/${id}`, token),
  pastEvents: (event: string, token: string) => api.get<Array<{ id: string; title: string; at: string | null }>>(`/automations/events?event=${encodeURIComponent(event)}`, token),
  test: (data: AutomationDraft & { eventId: string }, token: string) => api.post<AutomationTestResult>('/automations/test', data, token),
  runs: (query: { automationId?: string; status?: string; before?: string }, token: string) => {
    const q = new URLSearchParams(Object.entries(query).filter(([, v]) => v) as Array<[string, string]>);
    return api.get<{ runs: AutomationRun[]; more: boolean }>(`/automations/runs?${q}`, token);
  },
  runAgain: (id: string, token: string) => api.post<AutomationRun>(`/automations/runs/${id}/again`, {}, token),
  identities: (token: string) => api.get<AutomationIdentity[]>('/automations/identities', token),
  saveIdentity: (data: { _id?: string; name: string; roleId: string; enabled?: boolean; projects: Array<{ projectId: string; designationId: string }> }, token: string) =>
    data._id ? api.put<AutomationIdentity>(`/automations/identities/${data._id}`, data, token) : api.post<AutomationIdentity>('/automations/identities', data, token),
  removeIdentity: (id: string, token: string) => api.delete(`/automations/identities/${id}`, token),
  limits: (token: string) => api.get<AutomationLimits>('/automations/settings', token),
  saveLimits: (data: AutomationLimits, token: string) => api.put<AutomationLimits>('/automations/settings', data, token),
};

// ── Risk radar (AUT-106) ──────────────────────────────────────────────────
export type RadarRing = 'projects' | 'customers' | 'people' | 'cash';
export type RiskLevel = 'red' | 'amber' | 'watch';
export interface Risk {
  key: string;
  ring: RadarRing;
  type: string;
  id: string;
  title: string;
  subtitle: string | null;
  link: string | null;
  score: number;
  level: RiskLevel;
  /** Against a week ago; null while there is nothing to compare with. */
  trend: { change: number; since: string } | null;
  reasons: Array<{ signal: string; label: string; text: string; points: number }>;
  owner: { id: string; name: string } | null;
  departments: string[];
  teamIds: string[];
  /** Open follow-ups. */
  followUps: number;
}
export interface RadarData {
  computedAt: string;
  redScore: number;
  amberScore: number;
  risks: Risk[];
  teams: Array<{ id: string; name: string }>;
  failed: string[];
  canManage: boolean;
}
export interface RiskFollowUp {
  id: string;
  ring: RadarRing;
  type: string;
  recordId: string;
  assignee: { id: string; name: string };
  createdBy: { id: string; name: string };
  note: string;
  dueDate: string | null;
  status: 'open' | 'done';
  outcome: string;
  createdAt: string;
  doneAt: string | null;
  canClose: boolean;
}
export type MyRiskFollowUp = RiskFollowUp & { title: string | null; link: string | null; risk: { level: RiskLevel; score: number; reasons: string[] } | null };
export interface RiskDetail extends Risk {
  history: Array<{ day: string; score: number }>;
  followUpList: RiskFollowUp[];
}
export interface RadarSignalSetting {
  key: string;
  ring: RadarRing;
  label: string;
  description: string;
  weight: number;
  defaultWeight: number;
  params: Array<{ key: string; label: string; default: number; min: number; max: number; value: number }>;
}
export interface RadarSettingsData {
  redScore: number;
  amberScore: number;
  digestEnabled: boolean;
  digestWeekday: number;
  signals: RadarSignalSetting[];
}

export const radarApi = {
  get: (token: string, fresh = false) => api.get<RadarData>(`/radar${fresh ? '?fresh=1' : ''}`, token),
  risk: (r: Pick<Risk, 'ring' | 'type' | 'id'>, token: string) => api.get<RiskDetail>(`/radar/risks/${r.ring}/${r.type}/${r.id}`, token),
  settings: (token: string) => api.get<RadarSettingsData>('/radar/settings', token),
  saveSettings: (data: Omit<RadarSettingsData, 'signals'> & { signals: Array<{ key: string; weight: number; params: Record<string, number> }> }, token: string) => api.put<RadarSettingsData>('/radar/settings', data, token),
  addFollowUp: (data: { ring: string; type: string; id: string; assigneeId: string; note?: string; dueDate?: string }, token: string) => api.post<RiskFollowUp>('/radar/follow-ups', data, token),
  followUps: (token: string) => api.get<MyRiskFollowUp[]>('/radar/follow-ups', token),
  finishFollowUp: (id: string, outcome: string, token: string) => api.post<RiskFollowUp>(`/radar/follow-ups/${id}/done`, { outcome }, token),
};

// ── Control guard (AUT-110) ───────────────────────────────────────────────
export type GuardArea = 'expenses' | 'payroll' | 'access' | 'sales';
export type GuardLevel = 'high' | 'medium' | 'low';
export type GuardStatus = 'open' | 'fine' | 'case' | 'closed';
export type GuardOutcome = 'confirmed' | 'no_issue';
type GuardPerson = { id: string; name: string };
export interface GuardAlertRow {
  id: string;
  detector: string;
  label: string;
  area: GuardArea;
  level: GuardLevel;
  summary: string;
  status: GuardStatus;
  outcome: GuardOutcome | null;
  owner: GuardPerson | null;
  createdAt: string;
  updatedAt: string;
}
export interface GuardAlertDetail extends GuardAlertRow {
  evidence: Array<{ text: string; link: string | null; at: string | null }>;
  audit: Array<{ id: string; action: string; by: string; at: string }>;
  history: Array<{ at: string; action: 'found' | 'fine' | 'case' | 'closed' | 'reopened' | 'owner' | 'note'; note: string | null; by: string | null }>;
  /** Who may own it: everyone who can see it. */
  reviewers: GuardPerson[];
}
export interface GuardInbox {
  alerts: GuardAlertRow[];
  counts: { open: number; case: number; done: number };
  canManage: boolean;
  lastRun: { at: string; failed: string[] } | null;
}
export interface GuardDetectorSetting {
  key: string;
  area: GuardArea;
  label: string;
  description: string;
  enabled: boolean;
  level: GuardLevel;
  params: Array<{ key: string; label: string; default: number; min: number; max: number; value: number }>;
}
export interface GuardSettingsData {
  lookbackDays: number;
  moneyPermissions: string[];
  financeOwnerId: string | null;
  accessOwnerId: string | null;
  financeReviewers: GuardPerson[];
  accessReviewers: GuardPerson[];
  detectors: GuardDetectorSetting[];
}
export interface GuardDecision {
  action: 'fine' | 'case' | 'close' | 'reopen';
  note: string;
  ownerId?: string;
  outcome?: GuardOutcome;
}
export const guardApi = {
  alerts: (status: 'open' | 'case' | 'done', token: string) => api.get<GuardInbox>(`/guard/alerts?status=${status}`, token),
  alert: (id: string, token: string) => api.get<GuardAlertDetail>(`/guard/alerts/${id}`, token),
  decide: (id: string, data: GuardDecision, token: string) => api.post<GuardAlertDetail>(`/guard/alerts/${id}/decide`, data, token),
  setOwner: (id: string, ownerId: string | null, token: string) => api.post<GuardAlertDetail>(`/guard/alerts/${id}/owner`, { ownerId }, token),
  addNote: (id: string, note: string, token: string) => api.post<GuardAlertDetail>(`/guard/alerts/${id}/notes`, { note }, token),
  run: (token: string) => api.post<{ failed: number }>('/guard/run', {}, token),
  settings: (token: string) => api.get<GuardSettingsData>('/guard/settings', token),
  saveSettings: (data: Partial<Omit<GuardSettingsData, 'detectors'>> & { detectors?: Array<{ key: string; enabled: boolean; level: GuardLevel; params: Record<string, number> }> }, token: string) => api.put<GuardSettingsData>('/guard/settings', data, token),
};

// ── HR assistant in Me (AUT-116) ───────────────────────────────────────────────
/** Where an answer comes from: one of your pages in Me, or a policy at a version. */
export interface AssistantSource { id: string; label: string; link: string | null; version?: number }
/** Something the assistant filled in for you. Nothing is sent until you send it. */
export type AssistantDraft =
  | { id: string; kind: 'leave'; leaveTypeId: string; leaveType: string; startDate: string; endDate: string; halfDay: boolean; reason: string; days: number; warning: string | null }
  | { id: string; kind: 'expense'; category: string; description: string; amount: number | null; currency: string; expenseDate: string }
  | { id: string; kind: 'hr_question'; question: string };
export interface AssistantTurn {
  id: string;
  question: string;
  answer: string;
  sources: AssistantSource[];
  drafts: AssistantDraft[];
  unsure: boolean;
  steps: string[];
  at: string;
}
export interface HrQuestionRow {
  id: string;
  question: string;
  status: 'open' | 'answered' | 'closed';
  answer: string | null;
  fromAssistant: boolean;
  askedAt: string;
  answeredAt: string | null;
  employee?: { _id: string; name: string; employeeCode?: string; department?: string };
  answeredBy?: string | null;
}
export const hrAssistantApi = {
  get: (token: string) => api.get<{ enabled: boolean; turns: AssistantTurn[] }>('/me/hr/assistant', token),
  ask: (question: string, token: string) => api.post<AssistantTurn>('/me/hr/assistant/ask', { question }, token),
  clear: (token: string) => api.delete('/me/hr/assistant', token),
  outcome: (turnId: string, used: boolean, token: string) => api.post(`/me/hr/assistant/turns/${turnId}/outcome`, { used }, token),
  myQuestions: (token: string) => api.get<HrQuestionRow[]>('/me/hr/questions', token),
  sendQuestion: (question: string, fromAssistant: boolean, token: string) => api.post<HrQuestionRow>('/me/hr/questions', { question, fromAssistant }, token),
  /** HR: questions from the people they reach. */
  list: (token: string, status?: string) => api.get<HrQuestionRow[]>(`/hrms/questions${status ? `?status=${status}` : ''}`, token),
  answer: (id: string, body: { answer?: string; close?: boolean }, token: string) => api.post<HrQuestionRow>(`/hrms/questions/${id}/answer`, body, token),
};

/* Finance capture (AUT-117): a receipt or bill read into a draft, and bank match suggestions. */
export type CaptureField<T> = { value: T | null; confidence: number; low: boolean; note?: string };
export type ReceiptRead = {
  captureId: string;
  file: { url: string; name: string };
  fields: { merchant: CaptureField<string>; date: CaptureField<string>; amount: CaptureField<number>; currency: CaptureField<string>; tax: CaptureField<number>; description: CaptureField<string>; category: CaptureField<string>; projectId: CaptureField<string> };
  projects: Array<{ id: string; name: string }>;
  duplicates: Array<{ reference: string | null; description: string | null; amount: number | null; currency: string | null; expenseDate: string | null; status: string | null; why: string }>;
  ai: AiNote;
};
export type BillReadLine = { description: string; quantity: number; unitPrice: number; taxRate: number; confidence: number; low: boolean };
export type BillRead = {
  captureId: string;
  file: { url: string; name: string };
  fields: {
    vendorName: CaptureField<string>;
    vendor: CaptureField<{ id: string; name: string }>;
    vendorBillRef: CaptureField<string>;
    billDate: CaptureField<string>;
    dueDate: CaptureField<string>;
    currency: CaptureField<string>;
    poNumber: CaptureField<string>;
    subtotal: CaptureField<number>;
    taxTotal: CaptureField<number>;
    total: CaptureField<number>;
    lines: BillReadLine[];
    purchaseOrder: CaptureField<{ id: string; poNumber: string; total: number; currency: string }>;
  };
  duplicates: Array<{ id: string; number: string; vendorBillRef: string | null; total: number; currency: string; billDate: string | null; status: string; why: string }>;
  ai: AiNote;
};
export type BankSuggestion = { kind: 'entry' | 'invoice' | 'bill'; id: string; label: string; amount: number; date: string | null; confidence: number; level: 'high' | 'medium' | 'low'; reasons: string[]; link: string | null };
export type BankLineSuggestions = { id: string; date: string; description: string; reference: string | null; amount: number; /** Why a reconciled line was opened again (AUT-163). */ unreconciledReason?: string | null; suggestions: BankSuggestion[] };
export type BankAcceptResult = { accepted: number; results: Array<{ transactionId: string; ok: boolean; message: string }> };

export const financeCaptureApi = {
  readReceipt: (file: File, token: string) => sendForm<ReceiptRead>('POST', '/me/hr/expenses/read', {}, file, token),
  readBill: (file: File, token: string) => sendForm<BillRead>('POST', '/accounts/books/bills/read', {}, file, token),
  suggestions: (bankId: string, token: string) => api.get<BankLineSuggestions[]>(`/accounts/books/banks/${bankId}/suggestions`, token),
  accept: (items: Array<{ transactionId: string; kind: BankSuggestion['kind']; id: string }>, token: string) => api.post<BankAcceptResult>('/accounts/books/bank-transactions/accept', { items }, token),
};

/* Release notes (AUT-118): three drafts per version and environment; customer notes in the portal. */
export type ReleaseNoteView = {
  id: string;
  versionId: string;
  versionName: string;
  environmentId: string | null;
  environmentName: string | null;
  status: 'draft' | 'published';
  customer: string;
  /** null when you may not read service tickets. */
  support: string | null;
  internal: string;
  internalLabels: string[];
  counts: { issues: number; internal: number; tickets: number; requirements: number };
  draftedAt: string;
  publishedAt: string | null;
  notifiedAt: string | null;
  notified: number;
  usedAi: boolean;
  aiNote?: string | null;
  removedFromCustomer?: number;
};
export type PortalReleaseNote = {
  id: string;
  project: string;
  version: string;
  environment: string | null;
  publishedAt: string;
  notes: string;
  forYou: { fixed: Array<{ subject: string; reportedAt: string }>; delivered: Array<{ key: string; title: string }> };
};
export const releaseNotesApi = {
  list: (projectId: string, versionId: string, token: string) => api.get<ReleaseNoteView[]>(`/projects/${projectId}/release-notes?versionId=${encodeURIComponent(versionId)}`, token),
  draft: (projectId: string, body: { versionId: string; environmentId?: string | null; internalLabels?: string }, token: string) => api.post<ReleaseNoteView>(`/projects/${projectId}/release-notes/draft`, body, token),
  update: (projectId: string, id: string, body: Partial<Pick<ReleaseNoteView, 'customer' | 'support' | 'internal'>>, token: string) => api.patch<ReleaseNoteView>(`/projects/${projectId}/release-notes/${id}`, body, token),
  publish: (projectId: string, id: string, body: Partial<Pick<ReleaseNoteView, 'customer' | 'support' | 'internal'>> & { notifyReporters?: boolean }, token: string) =>
    api.post<ReleaseNoteView & { notified: number }>(`/projects/${projectId}/release-notes/${id}/publish`, body, token),
  portal: (token: string) => api.get<PortalReleaseNote[]>('/customer/release-notes', token),
};

/* Review helper (AUT-119): evidence pack, AI draft (never a rating), wording check. */
export type ReviewEvidencePack = {
  period: { from: string; to: string };
  work: {
    issuesCompleted: number;
    byType: Record<string, number>;
    bySize: { small: number; medium: number; large: number; unsized: number };
    storyPoints: number;
    onTime: { withDueDate: number; onTime: number };
    issues: Array<{ ref: string; key: string; title: string; type: string; size: string; points: number | null; completedOn: string; onTime: boolean | null; link: string }>;
    notShown: number;
    hoursLogged: number;
    releases: Array<{ ref: string; project: string; version: string; environment: string; releasedOn: string; issues: number }>;
  };
  support: { resolved: number; withDueTime: number; resolvedInTime: number; ratings: { count: number; average: number | null }; comments: Array<{ ref: string; score: number; comment: string; on: string }> };
  trainings: Array<{ ref: string; title: string; completedOn: string }>;
  lastGoals: Array<{ ref: string; title: string; comment: string | null; cycle: string }>;
  recognition: unknown[];
  neverUsed: string[];
};
export type ReviewDraft = { strengths: Array<{ text: string; evidence: string[] }>; growth: Array<{ text: string; evidence: string[] }>; text: string; note: string; ai: AiNote };
export type WordingFlag = { phrase: string; start: number; end: number; kind: 'biased' | 'personality' | 'vague' | 'unsupported' | 'personal'; why: string; suggestion: string; source: 'list' | 'ai' };
export const reviewHelperApi = {
  evidence: (reviewId: string, token: string, refresh = false) => api.get<{ pack: ReviewEvidencePack; builtAt: string; aiAvailable: boolean }>(`/hrms/reviews/${reviewId}/evidence${refresh ? '?refresh=1' : ''}`, token),
  draft: (reviewId: string, token: string) => api.post<ReviewDraft>(`/hrms/reviews/${reviewId}/ai/draft`, {}, token),
  wording: (reviewId: string, text: string, token: string) => api.post<{ flags: WordingFlag[]; ai: AiNote | null }>(`/hrms/reviews/${reviewId}/wording-check`, { text }, token),
  shownToMe: (reviewId: string, token: string) =>
    api.get<{ shown: boolean; pack: ReviewEvidencePack | null; builtAt?: string; openedBy: Array<{ name: string; lastAt: string }>; aiDrafts: number }>(`/hrms/reviews/${reviewId}/evidence-shown`, token),
};

/* Issue trash (AUT-121) */
export const issueTrashApi = {
  list: (projectId: string, token: string) => api.get<TrashEntry[]>(`/projects/${projectId}/trash`, token),
  restore: (projectId: string, trashId: string, token: string) => api.post<{ restored: number; key: string }>(`/projects/${projectId}/trash/${trashId}/restore`, {}, token),
  purge: (projectId: string, trashId: string, token: string) => api.delete<{ purged: number }>(`/projects/${projectId}/trash/${trashId}`, token),
};

// ── Attendance corrections and work from home (AUT-183) ─────────────────────
export interface AttendanceRequest {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string };
  kind: 'correction' | 'wfh';
  dates: string[];
  status: 'present' | 'remote' | 'half_day';
  inTime?: string;
  outTime?: string;
  reason: string;
  attachment?: { originalName?: string; mimeType?: string; size?: number } | null;
  state: 'pending' | 'approved' | 'rejected' | 'cancelled';
  stage: 'manager' | 'hr';
  closedMonths: string[];
  decidedBy?: string | { _id: string; name: string };
  decisionNote?: string;
  createdAt: string;
}
export interface MyAttendanceRequests {
  requests: AttendanceRequest[];
  rules: { correctionWindowDays: number; wfhDaysPerMonth: number | null; correctionsInClosedMonths: boolean };
}
export type AttendanceRequestDraft = { kind: 'correction' | 'wfh'; date?: string; from?: string; to?: string; status?: string; inTime?: string; outTime?: string; reason: string };
export const attendanceRequestsApi = {
  mine: (token: string) => api.get<MyAttendanceRequests>('/me/hr/attendance-requests', token),
  create: (d: AttendanceRequestDraft, file: File | null, token: string) =>
    sendForm<AttendanceRequest>('POST', '/me/hr/attendance-requests', { kind: d.kind, date: d.date, from: d.from, to: d.to, status: d.status, inTime: d.inTime, outTime: d.outTime, reason: d.reason }, file, token),
  cancel: (id: string, token: string) => api.post<AttendanceRequest>(`/me/hr/attendance-requests/${id}/cancel`, {}, token),
  decideForTeam: (id: string, status: 'approved' | 'rejected', token: string) => api.patch<AttendanceRequest>(`/me/hr/team/attendance-requests/${id}/decision`, { status }, token),
  list: (token: string, state?: string) => api.get<AttendanceRequest[]>(`/hrms/attendance-requests${state ? `?state=${state}` : ''}`, token),
  decide: (id: string, status: 'approved' | 'rejected', token: string, note?: string) => api.post<AttendanceRequest>(`/hrms/attendance-requests/${id}/decision`, { status, note }, token),
  openFile: (id: string, hr: boolean, token: string) => openProtectedFile(`${hr ? '/hrms' : '/me/hr'}/attendance-requests/${id}/file`, token),
};

// ── My details in Me (AUT-184) ───────────────────────────────────────────────
export type DetailSection = 'phone' | 'personalEmail' | 'emergencyContact' | 'address' | 'maritalStatus' | 'legalName' | 'idNumbers' | 'bank';
export type DetailMode = 'direct' | 'approval' | 'hr_only';
export type DetailAddress = { line1: string; line2: string; city: string; state: string; postalCode: string; country: string };
export type DetailContact = { name: string; relationship: string; phone: string };
export type DetailBank = { accountName: string; accountNumber: string; bankName: string; routingType: string; routingCode: string; branch: string };
export type DetailValues = {
  phone: string;
  personalEmail: string;
  emergencyContact: DetailContact | null;
  address: DetailAddress | null;
  maritalStatus: string;
  legalName: string;
  idNumbers: Array<{ type: string; number: string }>;
  bank: DetailBank | null;
};
export type DetailChange = {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string };
  section: DetailSection;
  mode: 'direct' | 'approval' | 'hr';
  state: 'pending' | 'applied' | 'rejected' | 'cancelled';
  from: string;
  to: string;
  reason?: string;
  proof?: { originalName?: string; mimeType?: string; size?: number } | null;
  nearPayroll?: string | null;
  requestedBy?: string | { _id: string; name: string };
  decidedBy?: string | { _id: string; name: string } | null;
  decidedAt?: string;
  decisionNote?: string;
  createdAt: string;
};
export type MyDetailsData = { details: DetailValues; policy: Record<DetailSection, DetailMode>; changes: DetailChange[] };

export const myDetailsApi = {
  mine: (token: string) => api.get<MyDetailsData>('/me/hr/details', token),
  change: (section: DetailSection, value: unknown, reason: string, file: File | null, token: string) =>
    sendForm<DetailChange>('POST', '/me/hr/details', { section, value: typeof value === 'string' ? value : JSON.stringify(value), reason }, file, token),
  cancel: (id: string, token: string) => api.post<DetailChange>(`/me/hr/details/${id}/cancel`, {}, token),
  openProof: (id: string, hr: boolean, token: string) => openProtectedFile(`${hr ? '/hrms/details/changes' : '/me/hr/details'}/${id}/proof`, token),
  list: (token: string, state?: string) => api.get<DetailChange[]>(`/hrms/details/changes${state ? `?state=${state}` : ''}`, token),
  decide: (id: string, status: 'approved' | 'rejected', token: string, note?: string) => api.post<DetailChange>(`/hrms/details/changes/${id}/decision`, { status, note }, token),
  employee: (employeeId: string, token: string, reveal = false) => api.get<MyDetailsData>(`/hrms/employees/${employeeId}/details${reveal ? '?reveal=1' : ''}`, token),
};

// ── HR letters (AUT-185) ─────────────────────────────────────────────────────
export type LetterKind = 'experience' | 'relieving' | 'salary_certificate' | 'address_proof' | 'employment' | 'visa' | 'promotion' | 'other';
export type LetterTemplate = { _id: string; kind: LetterKind; name: string; body: string; requestable: boolean; autoOn: 'exit' | 'promotion' | null; archivedAt?: string | null };
export type LetterSettings = { signatoryName: string; signatoryTitle: string; typedSignature: boolean; hasStamp: boolean };
export type HrLetter = {
  _id: string;
  employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string; designation?: string };
  kind: LetterKind;
  title: string;
  purpose?: string;
  status: 'requested' | 'issued' | 'rejected' | 'cancelled' | 'revoked';
  number?: string;
  verificationCode?: string;
  issuedAt?: string | null;
  issuedBy?: string | { _id: string; name: string } | null;
  auto?: 'exit' | 'promotion' | null;
  decisionNote?: string;
  createdAt: string;
};
export type LetterVerification = { valid: boolean; withdrawn?: boolean; company?: string; letter?: string; number?: string; issuedOn?: string; name?: string };

export const lettersApi = {
  mine: (token: string) => api.get<{ kinds: Array<{ kind: LetterKind; name: string }>; letters: HrLetter[] }>('/me/hr/letters', token),
  request: (kind: LetterKind, purpose: string, token: string) => api.post<HrLetter>('/me/hr/letters', { kind, purpose }, token),
  cancel: (id: string, token: string) => api.post<HrLetter>(`/me/hr/letters/${id}/cancel`, {}, token),
  openPdf: (id: string, hr: boolean, token: string) => openProtectedFile(`${hr ? '/hrms' : '/me/hr'}/letters/${id}/pdf`, token),
  list: (token: string, status?: string) => api.get<HrLetter[]>(`/hrms/letters${status ? `?status=${status}` : ''}`, token),
  templates: (token: string) => api.get<LetterTemplate[]>('/hrms/letters/templates', token),
  saveTemplate: (t: Partial<LetterTemplate>, token: string) => (t._id ? api.put<LetterTemplate>(`/hrms/letters/templates/${t._id}`, t, token) : api.post<LetterTemplate>('/hrms/letters/templates', t, token)),
  archiveTemplate: (id: string, token: string) => api.post<LetterTemplate>(`/hrms/letters/templates/${id}/archive`, { archived: true }, token),
  settings: (token: string) => api.get<LetterSettings>('/hrms/letters/settings', token),
  saveSettings: (s: { signatoryName: string; signatoryTitle: string; typedSignature: boolean; removeStamp?: boolean }, stamp: File | null, token: string) =>
    sendForm<LetterSettings>('PUT', '/hrms/letters/settings', { signatoryName: s.signatoryName, signatoryTitle: s.signatoryTitle, typedSignature: String(s.typedSignature), removeStamp: s.removeStamp ? 'true' : undefined }, stamp, token),
  preview: (body: { letterId?: string; employeeId?: string; templateId?: string }, token: string) => api.post<{ templateId: string; kind: LetterKind; title: string; body: string }>('/hrms/letters/preview', body, token),
  issue: (body: { letterId?: string; employeeId?: string; templateId?: string; title?: string; body?: string; purpose?: string }, token: string) => api.post<HrLetter>('/hrms/letters', body, token),
  reject: (id: string, note: string, token: string) => api.post<HrLetter>(`/hrms/letters/${id}/reject`, { note }, token),
  revoke: (id: string, reason: string, token: string) => api.post<HrLetter>(`/hrms/letters/${id}/revoke`, { reason }, token),
  verify: (slug: string, code: string) => api.get<LetterVerification>(`/public/careers/${encodeURIComponent(slug)}/verify/${encodeURIComponent(code)}`),
};

// ── Tax planning (AUT-186) ───────────────────────────────────────────────────
export type TaxBand = { from: number; to?: number | null; rate: number };
export type TaxRegime = { code: string; name: string; bands: TaxBand[]; standardDeduction: number; allowsSections: boolean; rebateIncomeLimit?: number | null; rebateMax?: number | null; cessPercent: number };
export type TaxSection = { code: string; name: string; limit?: number | null; regimes: string[]; needsLandlord?: boolean; help?: string };
export type TaxYear = {
  _id: string;
  label: string;
  startPeriod: string;
  declarationOpens?: string | null;
  declarationCloses?: string | null;
  proofOpens?: string | null;
  proofCloses?: string | null;
  regimes: TaxRegime[];
  defaultRegime: string;
  sections: TaxSection[];
  taxRuleCode: string;
  taxIdType?: string;
  active: boolean;
};
export type TaxItem = {
  _id: string;
  section: string;
  description: string;
  declared: number;
  proofAmount?: number | null;
  proofs: Array<{ originalName?: string; size?: number; at?: string }>;
  landlord?: { name?: string; taxId?: string; address?: string; monthlyRent?: number } | null;
  status: 'declared' | 'submitted' | 'verified' | 'rejected';
  verifiedAmount?: number | null;
  reviewNote?: string;
};
export type TaxDeclaration = { _id: string; employeeId: string | { _id: string; name: string; employeeCode?: string; department?: string }; taxYearId: string; regime: string; items: TaxItem[]; declaredAt?: string | null };
export type TaxProjection = { taxYear: string; regime: string; projectedGross: number; standardDeduction: number; deductions: number; taxable: number; annualTax: number; deductedSoFar: number; monthsLeft: number; thisMonth: number };
export type MyTax = { years: Array<TaxYear & { canDeclare: boolean; canProve: boolean; proofDeadlinePassed: boolean; declaration: TaxDeclaration | null }>; latestProjection: (Partial<TaxProjection> & { period: string }) | null };

export const taxApi = {
  mine: (token: string) => api.get<MyTax>('/me/hr/tax', token),
  declare: (yearId: string, body: { regime: string; items: Array<Partial<TaxItem>> }, token: string) => api.put<TaxDeclaration>(`/me/hr/tax/${yearId}`, body, token),
  proof: (yearId: string, itemId: string, amount: string, file: File, token: string) => sendForm<TaxDeclaration>('POST', `/me/hr/tax/${yearId}/items/${itemId}/proof`, { amount }, file, token),
  myStatement: (yearId: string, token: string) => api.get<{ html: string }>(`/me/hr/tax/${yearId}/statement`, token),
  openProof: (declarationId: string, itemId: string, index: number, hr: boolean, token: string) =>
    openProtectedFile(`${hr ? '/hrms' : '/me/hr'}/tax/declarations/${declarationId}/items/${itemId}/proofs/${index}`, token),
  years: (token: string) => api.get<TaxYear[]>('/hrms/tax/years', token),
  saveYear: (y: Partial<TaxYear>, token: string) => (y._id ? api.put<TaxYear>(`/hrms/tax/years/${y._id}`, y, token) : api.post<TaxYear>('/hrms/tax/years', y, token)),
  declarations: (yearId: string, token: string, status?: string) => api.get<TaxDeclaration[]>(`/hrms/tax/years/${yearId}/declarations${status ? `?status=${status}` : ''}`, token),
  review: (declarationId: string, itemId: string, body: { status: 'verified' | 'rejected'; amount?: number; note?: string }, token: string) =>
    api.post<TaxDeclaration>(`/hrms/tax/declarations/${declarationId}/items/${itemId}/review`, body, token),
  statement: (yearId: string, employeeId: string, token: string) => api.get<{ html: string }>(`/hrms/tax/years/${yearId}/statement/${employeeId}`, token),
  exportYear: (yearId: string, token: string) => openProtectedFile(`/hrms/tax/years/${yearId}/export`, token),
};

// ── Pulse and engagement surveys (AUT-190) ──
export type SurveyQuestionKind = 'rating' | 'enps' | 'single' | 'multi' | 'text';
export type SurveyQuestion = { key: string; kind: SurveyQuestionKind; text: string; options: string[]; required: boolean };
export type SurveyKind = 'pulse' | 'onboarding_30' | 'onboarding_60' | 'onboarding_90' | 'training';
export type SurveyAction = { _id: string; group?: string; text: string; ownerUserId?: string | null; dueDate?: string | null; done: boolean };
export type HrSurvey = {
  _id: string;
  title: string;
  description?: string;
  kind: SurveyKind;
  questions: SurveyQuestion[];
  audience: { everyone: boolean; departments: string[]; teamIds: string[]; levels: string[] };
  schedule: { repeat: 'once' | 'monthly'; dayOfMonth: number; openDays: number };
  status: 'draft' | 'active' | 'closed';
  actions: SurveyAction[];
  rounds?: Array<{ _id: string; label: string; opensAt: string; closesAt: string; invited: number; answered: number }>;
};
export type SurveyQuestionResult = { key: string; kind: SurveyQuestionKind; text: string; answers: number; average?: number | null; spread?: Record<string, number>; enps?: number | null; counts?: Record<string, number>; texts?: string[] };
export type SurveyResults = {
  survey: { _id: string; title: string };
  minGroupSize: number;
  groupBy: string;
  responses: number | null;
  groups: Array<{ group: string; responses: number | null; hidden?: boolean; note?: string; questions?: SurveyQuestionResult[] }>;
};
export type SurveyTrend = { minGroupSize: number; rounds: Array<{ label: string; responses: number | null; invited: number; enps?: number | null; hidden?: boolean }> };
export type MySurvey = { roundId: string; closesAt: string; title: string; description?: string; questions: SurveyQuestion[] };

export const surveysApi = {
  list: (token: string) => api.get<HrSurvey[]>('/hrms/surveys', token),
  create: (body: Partial<HrSurvey>, token: string) => api.post<HrSurvey>('/hrms/surveys', body, token),
  update: (id: string, body: Partial<HrSurvey>, token: string) => api.patch<HrSurvey>(`/hrms/surveys/${id}`, body, token),
  activate: (id: string, token: string) => api.post<HrSurvey>(`/hrms/surveys/${id}/activate`, {}, token),
  close: (id: string, token: string) => api.post<HrSurvey>(`/hrms/surveys/${id}/close`, {}, token),
  results: (id: string, groupBy: string, token: string, roundId = '') =>
    api.get<SurveyResults>(`/hrms/surveys/${id}/results?${new URLSearchParams(Object.entries({ groupBy, roundId }).filter(([, v]) => v) as [string, string][])}`, token),
  trend: (id: string, token: string) => api.get<SurveyTrend>(`/hrms/surveys/${id}/trend`, token),
  themes: (id: string, body: { groupBy?: string; group?: string; roundId?: string }, token: string) =>
    api.post<{ group: string; themes: Array<{ theme: string; summary: string; mentions: number | null }> }>(`/hrms/surveys/${id}/themes`, body, token),
  addAction: (id: string, body: { group?: string; text: string; ownerUserId?: string; dueDate?: string }, token: string) => api.post<SurveyAction[]>(`/hrms/surveys/${id}/actions`, body, token),
  setActionDone: (id: string, actionId: string, done: boolean, token: string) => api.patch<SurveyAction[]>(`/hrms/surveys/${id}/actions/${actionId}`, { done }, token),
  /** Me */
  mine: (token: string) => api.get<MySurvey[]>('/me/hr/surveys', token),
  answer: (roundId: string, answers: Record<string, unknown>, token: string) => api.post<{ answered: boolean }>(`/me/hr/surveys/${roundId}/answers`, { answers }, token),
};

// ── Quick Access pins (AUT-382) ─────────────────────────────────────────────

/** Record types plus the pin-only types of AUT-393. */
export type PinType = RecordType | 'doc_page' | 'doc_space' | 'board' | 'sprint' | 'saved_filter' | 'campaign';

export interface BookmarkItem {
  id: string;
  kind: 'record' | 'screen';
  /** The custom name, or the record's title / the screen's saved name. */
  label: string;
  title: string;
  subtitle?: string;
  status?: string;
  link: string;
  recordType?: PinType;
  recordId?: string;
  moduleId?: string | null;
  position: number;
  customLabel: boolean;
}

export interface BookmarkList {
  items: BookmarkItem[];
  /** Pins the person can no longer open; never listed (AUT-384). */
  hiddenCount: number;
  limit: number;
}

export type BookmarkPin = { kind: 'record'; recordType: PinType; recordId: string; label?: string } | { kind: 'screen'; path: string; label?: string };

export const bookmarksApi = {
  list: (token: string) => api.get<BookmarkList>('/bookmarks', token),
  pin: (pin: BookmarkPin, token: string) => api.post<{ item: BookmarkItem; created: boolean }>('/bookmarks', pin, token),
  rename: (id: string, label: string, token: string) => api.patch<{ item: BookmarkItem }>(`/bookmarks/${encodeURIComponent(id)}`, { label }, token),
  unpin: (id: string, token: string) => api.delete<{ removed: boolean }>(`/bookmarks/${encodeURIComponent(id)}`, token),
  reorder: (ids: string[], token: string) => api.put<BookmarkList>('/bookmarks/order', { ids }, token),
  removeUnavailable: (token: string) => api.delete<{ removed: number }>('/bookmarks/unavailable', token),
  /** The workspace's default pins, for its admins (AUT-394). */
  defaults: (token: string) => api.get<BookmarkList>('/bookmarks/defaults', token),
  setDefaults: (items: BookmarkPin[], token: string) => api.put<BookmarkList>('/bookmarks/defaults', { items }, token),
};
