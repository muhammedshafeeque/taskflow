/**
 * AUT-246: calendar event kinds are a workspace pick list, with today's kinds and keys as the defaults.
 */
import mongoose from 'mongoose';
import { registerPickList } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;

export const EVENT_KIND_LIST = 'calendar.event_kind';

registerPickList({
  key: EVENT_KIND_LIST,
  module: 'calendar',
  label: 'Event kinds',
  description: 'What a calendar event is, for filtering the calendar.',
  defaults: [
    { key: 'meeting', label: 'Meeting', system: true },
    { key: 'demo', label: 'Demo' },
    { key: 'review', label: 'Review' },
    { key: 'standup', label: 'Standup' },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: [T.CALENDAR.MEETING.MANAGE, T.CORE.COMPANY.UPDATE],
  usage: (orgId: Oid, key: string) => mongoose.model('CalendarEvent').countDocuments({ taskflowOrganizationId: orgId, kind: key }),
  replace: async (orgId: Oid, from: string, to: string) => {
    await mongoose.model('CalendarEvent').updateMany({ taskflowOrganizationId: orgId, kind: from }, { $set: { kind: to } });
  },
});
