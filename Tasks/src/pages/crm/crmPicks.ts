import { activeChoices, pickChoices } from '../../lib/pickLists';

/**
 * AUT-245: CRM lists each workspace keeps for itself. The arrays are the defaults the server starts from, used until
 * the workspace's own lists load. `keep` adds the value a record already has, so a switched-off option still shows.
 */
type Keep = string | readonly string[] | null | undefined;
const ACTIVITY_TYPES = [
  { id: 'call', label: 'Call' },
  { id: 'meeting', label: 'Meeting' },
  { id: 'email', label: 'Email' },
  { id: 'task', label: 'Task' },
  { id: 'note', label: 'Note' },
  { id: 'demo', label: 'Demo' },
  { id: 'follow_up', label: 'Follow-up' },
];
const CAMPAIGN_TYPES = [
  { id: 'inbound', label: 'Inbound' },
  { id: 'outbound', label: 'Outbound' },
  { id: 'event', label: 'Event' },
  { id: 'partner', label: 'Partner' },
  { id: 'other', label: 'Other' },
];

export const activityTypes = (keep?: Keep) => activeChoices('crm.activity_type', ACTIVITY_TYPES, keep);
export const allActivityTypes = () => pickChoices('crm.activity_type', ACTIVITY_TYPES);
export const campaignTypes = (keep?: Keep) => activeChoices('crm.campaign_type', CAMPAIGN_TYPES, keep);
export { lineCategories } from '../../lib/billingLineUtils';
