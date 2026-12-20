import { recordSharedOutcome } from '../../ai/layer/ai.layer';
import { SupportTriage, type TriageField, type TriageState } from './autopilot.models';

const AS_OUTCOME = { accepted: 'accepted', changed: 'edited', dismissed: 'dismissed' } as const;

/** Writes down what became of one suggestion, and of the triage as a whole the first time. */
export async function settle(ticketId: string, field: TriageField, from: TriageState[], to: keyof typeof AS_OUTCOME): Promise<boolean> {
  const row = await SupportTriage.findOneAndUpdate(
    { ticketId, suggestions: { $elemMatch: { field, state: { $in: from } } } },
    { $set: { 'suggestions.$.state': to } }
  ).select('taskflowOrganizationId activityId').lean();
  if (row) await recordSharedOutcome(String(row.taskflowOrganizationId), row.activityId, AS_OUTCOME[to]);
  return Boolean(row);
}

/**
 * Someone set a field of a ticket. When triage had a suggestion for it, that says whether the suggestion was right.
 * A support level that was set by itself is not judged: moving on to the next level later is normal work.
 */
export async function noteTicketChange(ticketId: string, values: Partial<Record<TriageField, unknown>>): Promise<void> {
  for (const [field, value] of Object.entries(values) as Array<[TriageField, unknown]>) {
    if (value === undefined || value === null || value === '') continue;
    const row = await SupportTriage.findOne({ ticketId, 'suggestions.field': field }).select('suggestions').lean();
    const s = row?.suggestions.find((x) => x.field === field);
    if (!s) continue;
    if (s.state === 'open') await settle(ticketId, field, ['open'], s.value === String(value) ? 'accepted' : 'changed');
    else if (s.state === 'auto' && field !== 'level' && s.value !== String(value)) await settle(ticketId, field, ['auto'], 'changed');
  }
}
