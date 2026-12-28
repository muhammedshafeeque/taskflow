import { activeChoices, pickChoices, pickProp } from './pickLists';

/**
 * AUT-246: the pick lists of assets, procurement, HR, calendar, documents, contracts and the customer portal. The
 * arrays are the defaults the server starts from, used until the workspace's own lists load; `keep` adds the value a
 * record already has, so an option switched off since still shows. Behaviour reads the option's properties.
 */
type Keep = string | readonly string[] | null | undefined;
const opt = (id: string, label: string) => ({ id, label });

const ASSET_CATEGORIES = [opt('laptop', 'Laptop'), opt('desktop', 'Desktop'), opt('mobile', 'Mobile'), opt('server', 'Server'), opt('network', 'Network'), opt('peripheral', 'Peripheral'), opt('other', 'Other')];
const PO_CATEGORIES = [opt('hardware', 'Hardware'), opt('software', 'Software'), opt('services', 'Services'), opt('subscription', 'Subscription'), opt('other', 'Other')];
const EMPLOYMENT_TYPES = [opt('full_time', 'Full time'), opt('part_time', 'Part time'), opt('contract', 'Contract'), opt('intern', 'Intern')];
const EVENT_KINDS = [opt('meeting', 'Meeting'), opt('demo', 'Demo'), opt('review', 'Review'), opt('standup', 'Standup'), opt('other', 'Other')];
const DOCUMENT_KINDS = [opt('proposal', 'Proposal'), opt('sow', 'SOW'), opt('policy', 'Policy'), opt('template', 'Template')];
const CONTRACT_KINDS = [opt('msa', 'MSA'), opt('retainer', 'Retainer'), opt('amc', 'AMC'), opt('hourly', 'Hourly'), opt('other', 'Other')];
const REQUEST_TYPES = [opt('bug', 'Bug'), opt('feature', 'Feature'), opt('suggestion', 'Suggestion'), opt('concern', 'Concern'), opt('other', 'Other')];

export const assetCategories = (keep?: Keep) => activeChoices('assets.category', ASSET_CATEGORIES, keep);
export const allAssetCategories = () => pickChoices('assets.category', ASSET_CATEGORIES);
/** Shows the network fields (hostname, IP…): server and network by default. */
export const hasNetworkDetails = (category?: string | null) => pickProp('assets.category', category, 'networkDetails', ['server', 'network']) === true;
/** Needs a data-wipe certificate before disposal: laptop, desktop, mobile and server by default. */
export const holdsCompanyData = (category?: string | null) => pickProp('assets.category', category, 'holdsData', ['laptop', 'desktop', 'mobile', 'server']) === true;

export const poCategories = (keep?: Keep) => activeChoices('procurement.po_category', PO_CATEGORIES, keep);
export const allPoCategories = () => pickChoices('procurement.po_category', PO_CATEGORIES);
/** What receiving an order of this category creates: asset, license, none, or never (services). */
export function poCreates(category?: string | null): string {
  const v = pickProp('procurement.po_category', category, 'creates');
  if (typeof v === 'string' && v) return v;
  return ({ hardware: 'asset', software: 'license', subscription: 'license', services: 'never' } as Record<string, string>)[category ?? ''] ?? 'none';
}

export const employmentTypes = (keep?: Keep) => activeChoices('hrms.employment_type', EMPLOYMENT_TYPES, keep);
export const allEmploymentTypes = () => pickChoices('hrms.employment_type', EMPLOYMENT_TYPES);

export const eventKinds = (keep?: Keep) => activeChoices('calendar.event_kind', EVENT_KINDS, keep);
export const allEventKinds = () => pickChoices('calendar.event_kind', EVENT_KINDS);

export const documentKinds = (keep?: Keep) => activeChoices('documents.kind', DOCUMENT_KINDS, keep);
export const allDocumentKinds = () => pickChoices('documents.kind', DOCUMENT_KINDS);

export const contractKinds = (keep?: Keep) => activeChoices('crm.contract_kind', CONTRACT_KINDS, keep);
export const allContractKinds = () => pickChoices('crm.contract_kind', CONTRACT_KINDS);

export const requestTypes = (keep?: Keep) => activeChoices('portal.request_type', REQUEST_TYPES, keep);
export const allRequestTypes = () => pickChoices('portal.request_type', REQUEST_TYPES);

/** An option's name from a list of choices, or the value itself. */
export const choiceLabel = (choices: Array<{ id: string; label: string }>, value?: string | null) => (value ? choices.find((c) => c.id === value)?.label ?? value : '—');
