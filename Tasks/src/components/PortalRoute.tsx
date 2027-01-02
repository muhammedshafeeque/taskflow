import { Navigate, useLocation, Outlet } from 'react-router-dom';
import PageSuspense from './PageSuspense';
import { useAuth } from '../contexts/useAuth';
import PortalLayout from './PortalLayout';
import { StartupLoader } from './StartupLoader';

export default function PortalRoute() {
  const { token, user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return <StartupLoader label="Opening your portal…" />;
  }

  if (!token || !user) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  if (user.userType === 'taskflow') {
    return <Navigate to="/" replace />;
  }

  const mustChangePassword = user?.mustChangePassword ?? false;
  const isProfilePage = location.pathname === '/portal/profile';
  if (mustChangePassword && !isProfilePage) {
    return <Navigate to="/portal/profile" replace />;
  }

  return (
    <PortalLayout>
      <PageSuspense><Outlet /></PageSuspense>
    </PortalLayout>
  );
}
