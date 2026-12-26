import { createContext, useContext } from 'react';
import { type AuthUser } from '../lib/api';

export interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  loading: boolean;
  login: (
    email: string,
    password: string
  ) => Promise<{ ok: boolean; error?: string; userType?: string; twoFactorChallenge?: string }>;
  verifyTwoFactor: (challengeToken: string, code: string) => Promise<{ ok: boolean; error?: string; userType?: string }>;
  /** A passkey as the second step (with a challenge) or as the whole sign-in (without one) (AUT-176). */
  signInWithPasskey?: (challengeToken?: string) => Promise<{ ok: boolean; error?: string; userType?: string }>;
  register: (name: string, email: string, password: string) => Promise<{ ok: boolean; error?: string; userType?: string }>;
  microsoftSso: (code: string, redirectUri?: string, state?: string) => Promise<{ ok: boolean; error?: string; twoFactorChallenge?: string }>;
  logout: () => void;
  updateUser: (user: AuthUser) => void;
  setAccessToken: (accessToken: string) => void;
  refreshUser: () => Promise<{ ok: boolean; error?: string }>;
  switchWorkspace: (organizationId: string) => Promise<{ ok: boolean; error?: string }>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
