import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  getUnreadCount,
  deleteNotification,
  getNotificationPreferences,
  updateNotificationPreferences,
  getWorkspaceChatDestinations,
  updateWorkspaceChatDestinations,
} from './notifications.controller';

const router = Router();

router.use(authMiddleware);

router.get('/', requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.LIST), asyncHandler(listNotifications));
router.get(
  '/unread-count',
  requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.READ),
  asyncHandler(getUnreadCount)
);
router.patch(
  '/:id/read',
  requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.MARK_READ),
  asyncHandler(markNotificationRead)
);
router.post(
  '/read-all',
  requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.MARK_ALL_READ),
  asyncHandler(markAllNotificationsRead)
);
router.patch(
  '/read-all',
  requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.MARK_ALL_READ),
  asyncHandler(markAllNotificationsRead)
);
router.delete(
  '/:id',
  requirePermission(TASK_FLOW_PERMISSIONS.INBOX.NOTIFICATION.DELETE),
  asyncHandler(deleteNotification)
);
router.get('/preferences', asyncHandler(getNotificationPreferences));
router.put('/preferences', asyncHandler(updateNotificationPreferences));
// The workspace's own Slack, Teams, Telegram and Discord destinations (AUT-438); changes need workspace admin.
router.get('/workspace-chat', asyncHandler(getWorkspaceChatDestinations));
router.put('/workspace-chat', asyncHandler(updateWorkspaceChatDestinations));

export const notificationsRoutes = router;

