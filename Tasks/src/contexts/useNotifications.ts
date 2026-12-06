import { createContext, useContext } from 'react';
import { type InAppNotification } from '../lib/api';

export interface PushNotificationPayload {
  title: string;
  body?: string;
  url?: string;
  data?: Record<string, unknown>;
}

export interface AppToastPayload {
  title: string;
  body?: string;
  url?: string;
  autoDismissMs?: number;
}

export interface NotificationsContextValue {
  /** Increments when a new inbox message is received (use as dependency to refetch inbox). */
  inboxVersion: number;
  /** Latest new message payload (from inbox:new event). */
  latestInboxMessage: Record<string, unknown> | null;
  /** Latest push notification (from notification:push event). */
  latestPushNotification: PushNotificationPayload | null;
  /** In-app notifications (persisted). */
  notifications: InAppNotification[];
  inboxUnreadCount: number;
  unreadCount: number;
  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  markInboxItemRead: (id: string) => Promise<void>;
  refreshInboxUnreadCount: () => Promise<void>;
  /** Dismiss the inbox toast. */
  dismissInboxToast: () => void;
  /** Dismiss the push toast. */
  dismissPushToast: () => void;
  /** Subscribe to project:refresh for a project. Returns unsubscribe. */
  subscribeProject: (projectId: string, onRefresh: () => void) => () => void;
  /** Global app-level toast for local success/error messages */
  appToast: AppToastPayload | null;
  showToast: (toast: AppToastPayload) => void;
  dismissAppToast: () => void;
}

export const NotificationsContext = createContext<NotificationsContextValue | null>(null);

export function useNotifications() {
  const ctx = useContext(NotificationsContext);
  return (
    ctx ?? {
      inboxVersion: 0,
      latestInboxMessage: null,
      latestPushNotification: null,
      notifications: [],
      inboxUnreadCount: 0,
      unreadCount: 0,
      markRead: async () => {},
      markAllRead: async () => {},
      markInboxItemRead: async () => {},
      refreshInboxUnreadCount: async () => {},
      dismissInboxToast: () => {},
      dismissPushToast: () => {},
      subscribeProject: () => () => {},
      appToast: null,
      showToast: () => {},
      dismissAppToast: () => {},
    }
  );
}
