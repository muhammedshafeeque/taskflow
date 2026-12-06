import { useEffect, useState, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { resolvePostAuthRoute } from '../lib/postAuthRedirect';

type GuestRouteProps = {
  children: ReactNode;
  /** When true, do not redirect if `?code=` is present (e.g. Microsoft OAuth return on /login). */
  allowOAuthCallback?: boolean;
};

export default function GuestRoute({ children, allowOAuthCallback = false }: GuestRouteProps) {
  const { token, user, loading, switchWorkspace } = useAuth();
  const location = useLocation();

  const oauthCode = allowOAuthCallback ? new URLSearchParams(location.search).get('code') : null;
  const skipRedirect = Boolean(oauthCode);
  const returnUrlRaw = new URLSearchParams(location.search).get('returnUrl');
  const safeReturnUrl =
    returnUrlRaw && returnUrlRaw.startsWith('/') && !returnUrlRaw.startsWith('//') ? returnUrlRaw : null;

  // Where to send a signed-in user: the return URL, or the home their account resolves to (worked out once per user).
  const needsResolve = !loading && Boolean(token) && !skipRedirect && !safeReturnUrl;
  const [resolved, setResolved] = useState<{ user: typeof user; path: string } | null>(null);
  useEffect(() => {
    if (!needsResolve) return;
    let cancelled = false;
    (async () => {
      const path = user ? await resolvePostAuthRoute(user, switchWorkspace) : '/';
      if (!cancelled) setResolved({ user, path });
    })();
    return () => {
      cancelled = true;
    };
  }, [needsResolve, user, switchWorkspace]);
  const redirectTo = loading || !token || skipRedirect ? null : (safeReturnUrl ?? (resolved?.user === user ? resolved.path : null));

  if (loading || (token && !skipRedirect && redirectTo === null)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[color:var(--bg-page)]">
        <div className="animate-pulse text-[color:var(--text-muted)]">Loading…</div>
      </div>
    );
  }

  if (redirectTo) {
    return <Navigate to={redirectTo} replace />;
  }

  return <>{children}</>;
}
