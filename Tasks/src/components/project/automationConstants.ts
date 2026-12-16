export const ACTION_TYPES: Array<{ value: string; label: string }> = [
  { value: 'assign', label: 'Assign to' },
  { value: 'set_status', label: 'Set status' },
  { value: 'set_priority', label: 'Set priority' },
  { value: 'add_label', label: 'Add label' },
  { value: 'notify_users', label: 'Notify' },
  { value: 'webhook', label: 'Call webhook' },
  { value: 'deny', label: 'Block it' },
];

/** What a rule can look at. `actor.*` is the person making the change (AUT-94). */
export const CONDITION_FIELDS: Array<{ value: string; label: string; kind: 'status' | 'priority' | 'type' | 'text' | 'user' | 'yesno' | 'designation' | 'level' }> = [
  { value: 'issue.status', label: 'Status', kind: 'status' },
  { value: 'old.status', label: 'Previous status', kind: 'status' },
  { value: 'issue.priority', label: 'Priority', kind: 'priority' },
  { value: 'issue.type', label: 'Type', kind: 'type' },
  { value: 'issue.assignee', label: 'Assignee', kind: 'user' },
  { value: 'issue.storyPoints', label: 'Story points', kind: 'text' },
  { value: 'actor.isAssignee', label: 'Person is the assignee', kind: 'yesno' },
  { value: 'actor.isReporter', label: 'Person is the reporter', kind: 'yesno' },
  { value: 'actor.isLead', label: 'Person is the project lead', kind: 'yesno' },
  { value: 'actor.designation', label: "Person's designation", kind: 'designation' },
  { value: 'actor.level', label: "Person's HR level", kind: 'level' },
];

export const NOTIFY_TARGETS = [
  { value: 'assignee', label: 'Assignee' },
  { value: 'reporter', label: 'Reporter' },
  { value: 'lead', label: 'Project lead' },
];
