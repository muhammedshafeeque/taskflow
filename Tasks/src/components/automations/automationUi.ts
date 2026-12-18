import type { AutomationActionDef, AutomationCatalog, AutomationDraft, AutomationFieldType, AutomationOp, AutomationRunStatus } from '../../lib/api';

/** Comparisons offered for each kind of field. */
export const OPS_FOR: Record<AutomationFieldType, Array<{ op: AutomationOp; label: string }>> = {
  text: [{ op: 'eq', label: 'is' }, { op: 'ne', label: 'is not' }, { op: 'contains', label: 'contains' }, { op: 'in', label: 'is one of' }, { op: 'exists', label: 'is filled in' }],
  number: [{ op: 'gte', label: 'is at least' }, { op: 'lte', label: 'is at most' }, { op: 'gt', label: 'is more than' }, { op: 'lt', label: 'is less than' }, { op: 'eq', label: 'is' }, { op: 'ne', label: 'is not' }],
  day: [{ op: 'gte', label: 'is on or after' }, { op: 'lte', label: 'is on or before' }, { op: 'eq', label: 'is' }, { op: 'exists', label: 'is filled in' }],
  person: [{ op: 'exists', label: 'is filled in' }, { op: 'eq', label: 'is (person id)' }],
  yesno: [{ op: 'eq', label: 'is' }],
  list: [{ op: 'contains', label: 'includes' }, { op: 'exists', label: 'has any' }],
};

export const STATUS_TONE: Record<AutomationRunStatus | string, 'green' | 'amber' | 'red' | 'blue' | 'slate' | 'violet'> = {
  done: 'green',
  failed: 'red',
  waiting: 'amber',
  running: 'blue',
  queued: 'blue',
  skipped: 'slate',
  pending: 'slate',
};

export const emptyDraft = (): AutomationDraft => ({ name: '', description: '', enabled: false, event: '', match: 'all', conditions: [], actions: [], identityId: null, oncePerRecord: false });

/** A new step of this action with its defaults filled in. */
export function newStep(def: AutomationActionDef) {
  return { id: Math.random().toString(16).slice(2, 10), type: def.key, params: Object.fromEntries(def.params.map((p) => [p.key, p.default ?? (p.type === 'people' ? [] : p.type === 'yesno' ? false : '')])) };
}

/** What changed since it was loaded, to warn before leaving. */
export const sameDraft = (a: AutomationDraft, b: AutomationDraft) => JSON.stringify(a) === JSON.stringify(b);

/** Fields of the chosen event that are people, for "who" pickers. */
export const personFields = (catalog: AutomationCatalog | null, event: string) => catalog?.events.find((e) => e.key === event)?.fields.filter((f) => f.type === 'person') ?? [];

export function when(iso?: string | null) {
  return iso ? new Date(iso).toLocaleString() : '—';
}
