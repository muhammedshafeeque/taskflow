import type { CrudField, Row } from '../../components/CrudPage';

/** Timesheet suggestions (AUT-109) in HR settings: shown as single fields, saved as one `timesheetDraft` object. */
const MINUTES = [
  ['commit', 'a commit', 45],
  ['pr', 'a pull request', 30],
  ['status', 'moving an issue to another status', 30],
  ['comment', 'a comment', 15],
  ['update', 'any other change to an issue', 10],
  ['ticket', 'a reply or other action on a ticket', 20],
] as const;

export const DRAFT_FIELDS: CrudField[] = [
  ...MINUTES.map(([key, label]): CrudField => ({ key: `draft_${key}`, label: `Timesheet draft: minutes for ${label}`, type: 'number', ...(key === 'commit' ? { help: 'How much time each activity is worth when a week is drafted. 0 leaves that activity out. Nothing is logged until the person accepts it.' } : {}) })),
  { key: 'draft_usePlanned', label: 'Timesheet draft: use planned time', type: 'checkbox', placeholder: 'Fill the rest of a day with the projects the person is planned on' },
];

export function draftFieldsIn(value: unknown): Row {
  const v = (value ?? {}) as Record<string, unknown>;
  return { ...Object.fromEntries(MINUTES.map(([key, , usual]) => [`draft_${key}`, v[key] ?? usual])), draft_usePlanned: v.usePlanned !== false } as Row;
}

export function draftFieldsOut(v: Row): Record<string, unknown> {
  return { ...Object.fromEntries(MINUTES.map(([key]) => [key, v[`draft_${key}`]])), usePlanned: v.draft_usePlanned !== false };
}
