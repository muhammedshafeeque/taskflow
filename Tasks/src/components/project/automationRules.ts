import type { ProjectMember, ProjectRule } from '../../lib/api';
import { ACTION_TYPES, CONDITION_FIELDS, NOTIFY_TARGETS } from './automationConstants';

export function describeAutomationRule(rule: ProjectRule, members: ProjectMember[]): string {
  const name = (id: string) => members.find((m) => m.user._id === id)?.user.name ?? id;
  const when = rule.trigger === 'issue.created' ? 'When created' : rule.trigger === 'worklog.creating' ? 'When time is logged' : 'When updated';
  const ifs = rule.conditions.map((c) => {
    const label = CONDITION_FIELDS.find((f) => f.value === c.field)?.label ?? c.field;
    if (c.op === 'in') return `${label} is one of ${(c.value as string[] | undefined)?.join(', ') || '(none chosen yet)'}`;
    if (typeof c.value === 'boolean') return `${label}: ${c.value ? 'yes' : 'no'}`;
    return `${label} ${c.op} ${c.op === 'exists' ? '' : String(c.value ?? '')}`.trim();
  });
  const thens = rule.actions.map((a) => {
    if (a.type === 'assign') return `assign ${['reporter', 'lead'].includes(String(a.to)) ? a.to : name(String(a.to))}`;
    if (a.type === 'set_status') return `status → ${a.status}`;
    if (a.type === 'set_priority') return `priority → ${a.priority}`;
    if (a.type === 'add_label') return `label +${a.label}`;
    if (a.type === 'notify_users') return `notify ${(a.to as string[]).map((t) => (NOTIFY_TARGETS.some((n) => n.value === t) ? t : name(t))).join(', ')}`;
    if (a.type === 'webhook') return 'webhook';
    if (a.type === 'deny') return `block: "${String(a.message ?? '')}"`;
    return a.type;
  });
  return `${when}${ifs.length ? ` if ${ifs.join(' and ')}` : ''} → ${thens.join(', ')}`;
}

/** Rules the builder can show and edit; the estimate-approval rules use fields and actions it does not offer. */
export function isAutomationRule(rule: ProjectRule): boolean {
  return (
    ['issue.created', 'issue.updated', 'worklog.creating'].includes(rule.trigger) &&
    rule.actions.some((a) => ACTION_TYPES.some((t) => t.value === a.type)) &&
    rule.conditions.every((c) => CONDITION_FIELDS.some((f) => f.value === c.field))
  );
}

/** A "one of" condition with nothing chosen never matches, so the rule would do nothing. */
export function isUnfinishedRule(rule: ProjectRule): boolean {
  return rule.conditions.some((c) => c.op === 'in' && !(c.value as unknown[] | undefined)?.length);
}


