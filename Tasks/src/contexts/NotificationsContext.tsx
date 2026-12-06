import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { io, Socket } from 'socket.io-client';
import { WS_URL, inboxApi, notificationsApi, type InAppNotification } from '../lib/api';
import { type AppToastPayload, NotificationsContext, type NotificationsContextValue, type PushNotificationPayload } from './useNotifications';

export function NotificationsProvider({
  children,
  token,
}: {
  children: ReactNode;
  token: string | null;
}) {
  const [inboxVersion, setInboxVersion] = useState(0);
  const [latestInboxMessage, setLatestInboxMessage] = useState<Record<string, unknown> | null>(null);
  const [latestPushNotification, setLatestPushNotification] = useState<PushNotificationPayload | null>(null);
  const [notifications, setNotifications] = useState<InAppNotification[]>([]);
  const [inboxUnreadCount, setInboxUnreadCount] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [appToast, setAppToast] = useState<AppToastPayload | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const projectCallbacksRef = useRef<Map<string, () => void>>(new Map());

  const showToast = useCallback((toast: AppToastPayload) => {
    setAppToast(toast);
  }, []);

  const dismissAppToast = useCallback(() => {
    setAppToast(null);
  }, []);

  const dismissInboxToast = useCallback(() => {
    setLatestInboxMessage(null);
  }, []);

  const dismissPushToast = useCallback(() => {
    setLatestPushNotification(null);
  }, []);

  const refreshInboxUnreadCount = useCallback(async () => {
    if (!token) return;
    const res = await inboxApi.unreadCount(token);
    if (res.success && res.data) setInboxUnreadCount(res.data.unread ?? 0);
  }, [token]);

  const subscribeProject = useCallback((projectId: string, onRefresh: () => void) => {
    projectCallbacksRef.current.set(projectId, onRefresh);
    const socket = socketRef.current;
    if (socket?.connected) socket.emit('subscribe:project', projectId);
    return () => {
      projectCallbacksRef.current.delete(projectId);
      if (socketRef.current?.connected) socketRef.current.emit('unsubscribe:project', projectId);
    };
  }, []);

  const markRead = useCallback(async (id: string) => {
    if (!token) return;
    const res = await notificationsApi.markRead(id, token);
    if (res.success && res.data) {
      const now = new Date().toISOString();
      setNotifications((prev) =>
        prev.map((n) =>
          n._id === id
            ? { ...n, isRead: true, readAt: (res.data as { readAt?: string }).readAt ?? now }
            : n
        )
      );
      setUnreadCount((c) => Math.max(0, c - 1));
    }
  }, [token]);

  const markAllRead = useCallback(async () => {
    if (!token) return;
    const res = await notificationsApi.markAllRead(token);
    if (res.success) {
      const now = new Date().toISOString();
      setNotifications((prev) =>
        prev.map((n) => ({ ...n, isRead: true, readAt: n.readAt ?? now }))
      );
      setUnreadCount(0);
    }
  }, [token]);

  const markInboxItemRead = useCallback(async (id: string) => {
    if (!token) return;
    const res = await inboxApi.markRead(id, token);
    if (res.success) setInboxUnreadCount((c) => Math.max(0, c - 1));
  }, [token]);

  useEffect(() => {
    if (!token) return;
    // initial load
    inboxApi.unreadCount(token).then((res) => {
      if (res.success && res.data) setInboxUnreadCount(res.data.unread ?? 0);
    });
    notificationsApi.unreadCount(token).then((res) => {
      if (res.success && res.data) setUnreadCount(res.data.unread ?? 0);
    });
    notificationsApi.list({ page: 1, limit: 20 }, token).then((res) => {
      if (res.success && res.data?.data) setNotifications(res.data.data);
    });
    const socket: Socket = io(WS_URL, {
      auth: { token },
      path: '/socket.io',
    });
    socketRef.current = socket;
    socket.on('inbox:new', (payload: Record<string, unknown>) => {
      setLatestInboxMessage(payload);
      setInboxVersion((v) => v + 1);
      setInboxUnreadCount((c) => c + 1);
    });
    socket.on('notification:push', (payload: PushNotificationPayload) => {
      setLatestPushNotification(payload);
    });
    socket.on('notification:new', (payload: InAppNotification) => {
      setNotifications((prev) => [payload, ...prev].slice(0, 50));
      setUnreadCount((c) => c + 1);
    });
    socket.on('project:refresh', (payload: { projectId?: string }) => {
      const pid = payload?.projectId;
      if (pid && typeof pid === 'string') {
        const cb = projectCallbacksRef.current.get(pid);
        if (cb) cb();
      }
    });
    socket.on('connect', () => {
      for (const projectId of projectCallbacksRef.current.keys()) {
        socket.emit('subscribe:project', projectId);
      }
    });
    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [token]);

  const value = useMemo<NotificationsContextValue>(
    () => ({
      inboxVersion,
      latestInboxMessage,
      latestPushNotification,
      notifications,
      inboxUnreadCount,
      unreadCount,
      markRead,
      markAllRead,
      markInboxItemRead,
      refreshInboxUnreadCount,
      dismissInboxToast,
      dismissPushToast,
      subscribeProject,
      appToast,
      showToast,
      dismissAppToast,
    }),
    [inboxVersion, latestInboxMessage, latestPushNotification, notifications, inboxUnreadCount, unreadCount, markRead, markAllRead, markInboxItemRead, refreshInboxUnreadCount, dismissInboxToast, dismissPushToast, subscribeProject, appToast, showToast, dismissAppToast]
  );

  return (
    <NotificationsContext.Provider value={value}>
      {children}
    </NotificationsContext.Provider>
  );
}

