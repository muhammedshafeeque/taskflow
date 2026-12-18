import type { ActionInput, Condition } from './automations.models';

/** Starting points offered in the builder. Nothing is saved until someone completes and saves one. */
type Recipe = { key: string; name: string; description: string; event: string; match: 'all' | 'any'; conditions: Condition[]; oncePerRecord: boolean; actions: Array<Omit<ActionInput, 'id'>> };

export const RECIPES: Recipe[] = [
  {
    key: 'deal_won',
    name: 'Deal won: get delivery going',
    description: 'Starts the handover, tells whoever runs delivery, and asks for people for the hours on the quotation.',
    event: 'deal.won',
    match: 'all',
    conditions: [],
    oncePerRecord: true,
    actions: [
      { type: 'start_handover', params: { pm: '' } },
      { type: 'notify', params: { people: [], title: 'Deal won: {{title}}', body: '{{accountName}}, {{currency}} {{value}}, {{quoteHours}} hours on the quotation. Sold by {{owner}}.' } },
      { type: 'create_demand', params: { title: 'Team for {{title}}', hours: '{{quoteHours}}', role: '', startInDays: 7, lastsDays: 60, priority: 'medium' } },
    ],
  },
  {
    key: 'sla_at_risk',
    name: 'Ticket about to miss its SLA: act',
    description: 'Moves the ticket up a support level, tells whoever is on call, and lets the customer know.',
    event: 'sla.at_risk',
    match: 'all',
    conditions: [{ field: 'minutesLeft', op: 'lte', value: 60 }, { field: 'minutesLeft', op: 'gt', value: 0 }],
    oncePerRecord: false,
    actions: [
      { type: 'escalate_ticket', params: { level: '', reason: 'The {{slaClock}} is due in {{minutesLeft}} minutes' } },
      { type: 'notify', params: { people: [], title: 'SLA at risk: {{title}}', body: '{{slaClock}} due in {{minutesLeft}} minutes. {{accountName}}, {{priority}} priority.' } },
      { type: 'reply_ticket', params: { body: 'We are working on this with priority and have brought in a senior engineer. We will update you here.', internal: false } },
    ],
  },
  {
    key: 'first_day',
    name: "New hire's first day",
    description: "Asks for their account, invites them to their teams' projects, and assigns a training.",
    event: 'employee.joined',
    match: 'all',
    conditions: [],
    oncePerRecord: true,
    actions: [
      { type: 'request_account', params: { role: '' } },
      { type: 'add_to_team_projects', params: {} },
      { type: 'assign_training', params: { training: '' } },
    ],
  },
  {
    key: 'invoice_late',
    name: 'Invoice 15 days overdue',
    description: 'Gives the account owner a task to chase it and pauses new work for the customer.',
    event: 'invoice.overdue',
    match: 'all',
    conditions: [{ field: 'daysOverdue', op: 'gte', value: 15 }],
    oncePerRecord: true,
    actions: [
      { type: 'follow_up', params: { kind: 'task', subject: 'Chase {{number}}: {{currency}} {{outstanding}} is {{daysOverdue}} days overdue', body: '', assignee: 'field:accountOwner', dueInDays: 1 } },
      { type: 'pause_work', params: { reason: 'Invoice {{number}} is more than 15 days overdue' } },
    ],
  },
];
