import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { setAddedCurrencyDigits } from '../lib/currencyDigits';
import { getPasskey, passkeyErrorText } from '../lib/passkey';
import { authApi, coreApi, organizationsApi, rememberSessionIdle, TASKFLOW_ACTIVE_ORG_STORAGE_KEY, type AuthUser } from '../lib/api';
import { ACTIVITY_EVENTS, isIdleExpired, lastActivity, markActivity, sessionIdleMinutes } from '../lib/sessionIdle';
import { AuthContext, type AuthContextValue } from './useAuth';
import { setRegional } from '../lib/regional';
import { setWorkspaceDefaults } from '../lib/workspaceDefaults';
import { setPickLists } from '../lib/pickLists';

const ACCESS_KEY = 'pm_access_token';
const REFRESH_KEY = 'pm_refresh_token';
const USER_KEY = 'pm_user';

function persistTaskflowWorkspace(user: AuthUser | null) {
  try {
    if (user?.userType === 'taskflow' && user.activeOrganizationId) {
      localStorage.setItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY, user.activeOrganizationId);
    } else {
      localStorage.removeItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

/** Keep a new sign-in's tokens; signing in counts as activity (AUT-76). */
function storeTokens(tokens: { accessToken: string; refreshToken: string; sessionIdleMinutes?: number }) {
  localStorage.setItem(ACCESS_KEY, tokens.accessToken);
  localStorage.setItem(REFRESH_KEY, tokens.refreshToken);
  rememberSessionIdle(tokens);
  markActivity(true);
}

/**
 * Signed in from an earlier visit but unused for longer than the idle timeout (AUT-76): end that session
 * before anything is shown. Runs while the provider's state is first set up.
 */
function endSessionIfIdleOnArrival(): void {
  const refreshToken = localStorage.getItem(REFRESH_KEY);
  if (!refreshToken || !isIdleExpired(lastActivity(), sessionIdleMinutes())) return;
  void authApi.logout(refreshToken);
  for (const key of [ACCESS_KEY, REFRESH_KEY, USER_KEY, TASKFLOW_ACTIVE_ORG_STORAGE_KEY]) localStorage.removeItem(key);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => {
    endSessionIfIdleOnArrival();
    try {
      const s = localStorage.getItem(USER_KEY);
      return s ? (JSON.parse(s) as AuthUser) : null;
    } catch {
      return null;
    }
  });
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(ACCESS_KEY));
  // Signed in from a previous visit: loading until the account is refreshed.
  const [loading, setLoading] = useState(() => Boolean(localStorage.getItem(ACCESS_KEY)));

  /** Sign out in this tab; with `endSession` also on the server (other tabs follow through the storage event). */
  const signOut = useCallback((endSession: boolean) => {
    const refreshToken = localStorage.getItem(REFRESH_KEY);
    if (endSession && refreshToken) void authApi.logout(refreshToken);
    setUser(null);
    setToken(null);
    localStorage.removeItem(ACCESS_KEY);
    localStorage.removeItem(REFRESH_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY);
  }, []);
  const logout = useCallback(() => signOut(true), [signOut]);

  // Sign out after inactivity (AUT-76): checked every minute and when the app is opened again.
  useEffect(() => {
    if (!token) return;
    if (lastActivity() === null) markActivity(true);
    const onActivity = () => markActivity();
    for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, onActivity, { passive: true });
    const check = () => {
      if (isIdleExpired(lastActivity(), sessionIdleMinutes())) signOut(true);
    };
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, onActivity);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [token, signOut]);

  // Dates and numbers the way this person (or their workspace) writes them (AUT-195).
  const userKey = user?.userType === 'taskflow' ? `${user.id}|${user.activeOrganizationId ?? ''}` : '';
  useEffect(() => {
    if (!token || !userKey) {
      setRegional(null);
      setWorkspaceDefaults(null);
      setPickLists(null);
      return;
    }
    let live = true;
    coreApi.getRegional(token).then((r) => {
      if (live && r.success && r.data) setRegional(r.data.effective);
    }).catch(() => undefined);
    // What new records start from, such as the base currency (AUT-240).
    coreApi.getDefaults(token).then((r) => {
      if (live && r.success && r.data) setWorkspaceDefaults(r.data);
    }).catch(() => undefined);
    // Decimal places of currencies added by hand (AUT-368).
    coreApi.currencyDigits(token).then((r) => {
      if (live && r.success && r.data) setAddedCurrencyDigits(r.data);
    }).catch(() => undefined);
    // The workspace's own pick lists, such as lead sources (AUT-245).
    coreApi.listPickLists(token).then((r) => {
      if (live && r.success && Array.isArray(r.data)) setPickLists(r.data);
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [token, userKey]);

  // Other tabs: follow their sign-out and pick up the tokens they refreshed.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === REFRESH_KEY && !e.newValue) signOut(false);
      else if (e.key === ACCESS_KEY && e.newValue) setToken(e.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [signOut]);

  useEffect(() => {
    // The server ended the session: no need to tell it again.
    const onUnauthorized = () => signOut(false);
    const onRefreshed = (ev: Event) => {
      const accessToken = (ev as CustomEvent<{ accessToken?: string }>).detail?.accessToken;
      if (accessToken) {
        setToken(accessToken);
        localStorage.setItem(ACCESS_KEY, accessToken);
      }
    };
    window.addEventListener('auth:unauthorized', onUnauthorized);
    window.addEventListener('auth:tokens-refreshed', onRefreshed);
    return () => {
      window.removeEventListener('auth:unauthorized', onUnauthorized);
      window.removeEventListener('auth:tokens-refreshed', onRefreshed);
    };
  }, [signOut]);

  const updateUser = useCallback((next: AuthUser) => {
    setUser(next);
    localStorage.setItem(USER_KEY, JSON.stringify(next));
    persistTaskflowWorkspace(next);
  }, []);

  const setAccessToken = useCallback((accessToken: string) => {
    setToken(accessToken);
    localStorage.setItem(ACCESS_KEY, accessToken);
  }, []);

  const refreshUser = useCallback(async () => {
    const accessToken = localStorage.getItem(ACCESS_KEY);
    if (!accessToken) return { ok: false, error: 'Not authenticated' };
    const res = await authApi.me(accessToken);
    if (!res.success || !res.data) {
      return { ok: false, error: (res as { message?: string }).message ?? 'Failed to refresh user' };
    }
    updateUser(res.data.user);
    return { ok: true };
  }, [updateUser]);

  // On load, refresh the stored account (same as refreshUser, with its results set only after the request).
  useEffect(() => {
    const accessToken = localStorage.getItem(ACCESS_KEY);
    if (!accessToken) return;
    let mounted = true;
    authApi
      .me(accessToken)
      .then((res) => {
        if (mounted && res.success && res.data) updateUser(res.data.user);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [updateUser]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await authApi.login(email, password);
      if (!res.success || !res.data) {
        return { ok: false, error: (res as { message?: string }).message ?? 'Login failed' };
      }
      if ('twoFactorRequired' in res.data) {
        return { ok: false, twoFactorChallenge: res.data.challengeToken };
      }
      const nextUser = res.data.user as AuthUser;
      setUser(nextUser);
      setToken(res.data.tokens.accessToken);
      storeTokens(res.data.tokens);
      localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
      persistTaskflowWorkspace(nextUser);
      return { ok: true, userType: res.data.user.userType };
    },
    []
  );

  const verifyTwoFactor = useCallback(async (challengeToken: string, code: string) => {
    const res = await authApi.verifyTwoFactor(challengeToken, code);
    if (!res.success || !res.data) {
      return { ok: false, error: (res as { message?: string }).message ?? 'Invalid code' };
    }
    const nextUser = res.data.user as AuthUser;
    setUser(nextUser);
    setToken(res.data.tokens.accessToken);
    storeTokens(res.data.tokens);
    localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
    persistTaskflowWorkspace(nextUser);
    return { ok: true, userType: res.data.user.userType };
  }, []);

  const signInWithPasskey = useCallback(async (challengeToken?: string) => {
    try {
      const opts = challengeToken ? await authApi.twoFactorPasskeyOptions(challengeToken) : await authApi.passkeyLoginOptions();
      if (!opts.success || !opts.data) return { ok: false, error: (opts as { message?: string }).message ?? 'Could not start the passkey step' };
      const credential = await getPasskey(opts.data.options);
      const res = challengeToken
        ? await authApi.verifyTwoFactorPasskey(challengeToken, opts.data.token, credential)
        : await authApi.passkeyLogin(opts.data.token, credential);
      if (!res.success || !res.data) return { ok: false, error: (res as { message?: string }).message ?? 'The passkey could not be verified' };
      const nextUser = res.data.user as AuthUser;
      setUser(nextUser);
      setToken(res.data.tokens.accessToken);
      storeTokens(res.data.tokens);
      localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
      persistTaskflowWorkspace(nextUser);
      return { ok: true, userType: res.data.user.userType };
    } catch (err) {
      return { ok: false, error: passkeyErrorText(err) };
    }
  }, []);

  const register = useCallback(
    async (name: string, email: string, password: string) => {
      const res = await authApi.register(name, email, password);
      if (!res.success || !res.data) {
        return { ok: false, error: (res as { message?: string }).message ?? 'Registration failed' };
      }
      const nextUser = res.data.user as AuthUser;
      setUser(nextUser);
      setToken(res.data.tokens.accessToken);
      storeTokens(res.data.tokens);
      localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
      persistTaskflowWorkspace(nextUser);
      return { ok: true, userType: res.data.user.userType };
    },
    []
  );

  const microsoftSso = useCallback(async (code: string, redirectUri?: string, state?: string) => {
    const res = await authApi.microsoftSso(code, redirectUri, state);
    if (!res.success || !res.data) {
      return { ok: false, error: (res as { message?: string }).message ?? 'SSO login failed' };
    }
    if ('twoFactorRequired' in res.data) {
      return { ok: false, twoFactorChallenge: res.data.challengeToken };
    }
    const nextUser = res.data.user as AuthUser;
    setUser(nextUser);
    setToken(res.data.tokens.accessToken);
    storeTokens(res.data.tokens);
    localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
    persistTaskflowWorkspace(nextUser);
    return { ok: true };
  }, []);

  const switchWorkspace = useCallback(async (organizationId: string) => {
    const accessToken = localStorage.getItem(ACCESS_KEY);
    if (!accessToken) return { ok: false, error: 'Not authenticated' };
    const res = await organizationsApi.switch(organizationId, accessToken);
    if (!res.success || !res.data) {
      return { ok: false, error: (res as { message?: string }).message ?? 'Switch workspace failed' };
    }
    const nextUser = res.data.user as AuthUser;
    setUser(nextUser);
    setToken(res.data.tokens.accessToken);
    storeTokens(res.data.tokens);
    localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
    persistTaskflowWorkspace(nextUser);
    return { ok: true };
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      token,
      loading,
      login,
      verifyTwoFactor,
      signInWithPasskey,
      register,
      microsoftSso,
      logout,
      updateUser,
      setAccessToken,
      refreshUser,
      switchWorkspace,
    }),
    [user, token, loading, login, verifyTwoFactor, signInWithPasskey, register, microsoftSso, logout, updateUser, setAccessToken, refreshUser, switchWorkspace]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

