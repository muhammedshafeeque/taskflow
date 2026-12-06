import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { authApi, organizationsApi, TASKFLOW_ACTIVE_ORG_STORAGE_KEY, type AuthUser } from '../lib/api';
import { closeMediaSession, MEDIA_SESSION_RENEW_MS, openMediaSession } from '../lib/mediaSession';
import { AuthContext, type AuthContextValue } from './useAuth';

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

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => {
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

  const logout = useCallback(() => {
    setUser(null);
    setToken(null);
    localStorage.removeItem(ACCESS_KEY);
    localStorage.removeItem(REFRESH_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(TASKFLOW_ACTIVE_ORG_STORAGE_KEY);
    closeMediaSession();
  }, []);

  useEffect(() => {
    if (!token) return;
    void openMediaSession(token);
    const renew = setInterval(() => void openMediaSession(token), MEDIA_SESSION_RENEW_MS);
    return () => clearInterval(renew);
  }, [token]);

  useEffect(() => {
    const onUnauthorized = () => logout();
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
  }, [logout]);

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
      localStorage.setItem(ACCESS_KEY, res.data.tokens.accessToken);
      localStorage.setItem(REFRESH_KEY, res.data.tokens.refreshToken);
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
    localStorage.setItem(ACCESS_KEY, res.data.tokens.accessToken);
    localStorage.setItem(REFRESH_KEY, res.data.tokens.refreshToken);
    localStorage.setItem(USER_KEY, JSON.stringify(nextUser));
    persistTaskflowWorkspace(nextUser);
    return { ok: true, userType: res.data.user.userType };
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
      localStorage.setItem(ACCESS_KEY, res.data.tokens.accessToken);
      localStorage.setItem(REFRESH_KEY, res.data.tokens.refreshToken);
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
    const nextUser = res.data.user as AuthUser;
    setUser(nextUser);
    setToken(res.data.tokens.accessToken);
    localStorage.setItem(ACCESS_KEY, res.data.tokens.accessToken);
    localStorage.setItem(REFRESH_KEY, res.data.tokens.refreshToken);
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
    localStorage.setItem(ACCESS_KEY, res.data.tokens.accessToken);
    localStorage.setItem(REFRESH_KEY, res.data.tokens.refreshToken);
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
      register,
      microsoftSso,
      logout,
      updateUser,
      setAccessToken,
      refreshUser,
      switchWorkspace,
    }),
    [user, token, loading, login, verifyTwoFactor, register, microsoftSso, logout, updateUser, setAccessToken, refreshUser, switchWorkspace]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

