/**
 * What an automation can do (AUT-105). Every action goes through the REST API, signed in as the automation's
 * service account, so it passes the same permission checks as a person. The exceptions send nothing but a message:
 * notifications (only to active members of the workspace), webhooks, and approval requests.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { TASK_FLOW_PERMISSIONS, PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { assertSafeOutboundUrl } from '../../utils/safeUrl';
import { User } from '../auth/user.model';
import { AtriumApiError, type AtriumApi } from '../mcp/mcp.api';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { OrganizationMember } from '../organizations/organizationMember.model';
import type { Facts } from './automations.models';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const DAY = 86_400_000;

export type ParamType = 'text' | 'longtext' | 'number' | 'url' | 'secret' | 'yesno' | 'person' | 'people' | 'project' | 'choice';
export interface ParamDef {
  key: string;
  label: string;
  type: ParamType;
  required?: boolean;
  help?: string;
  /** Fixed choices, or the name of a list from /automations/options. */
  options?: Array<{ value: string; label: string }> | string;
  default?: unknown;
}
export type Outcome = { message: string; link?: string; waitMinutes?: number; waitFor?: 'approval' };
export interface ActionContext {
  orgId: string;
  runId: string;
  stepId: string;
  name: string;
  title: string;
  link?: string;
  facts: Facts;
  params: Record<string, unknown>;
  api: AtriumApi;
}
export interface ActionDef {
  key: string;
  label: string;
  group: string;
  params: ParamDef[];
  /** Ids the event must lead to (any one of them). */
  about?: string[];
  needs: string[];
  /** Permissions needed in the project it works in. */
  projectNeeds?: string[];
  /** Doing it twice changes nothing more, so it may be tried again after an unclear failure. */
  repeatable?: boolean;
  describe: (p: Record<string, unknown>) => string;
  run: (c: ActionContext) => Promise<Outcome>;
}

/** Stops a step with a reason a person can act on. Never tried again by itself. */
export class StepError extends Error {}

const day = (offset: unknown) => new Date(Date.now() + (Number(offset) || 0) * DAY).toISOString().slice(0, 10);
const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
const idOf = (v: unknown) => (v && typeof v === 'object' && '_id' in v ? String((v as { _id: unknown })._id) : v ? String(v) : '');

/** "{{title}}" becomes the value of that field. */
export function fill(template: unknown, facts: Facts): unknown {
  if (typeof template !== 'string') return template;
  return template.replace(/\{\{\s*([\w]+)\s*\}\}/g, (_m, key: string) => {
    const v = facts[key];
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.join(', ');
    return typeof v === 'object' ? String((v as { name?: unknown }).name ?? '') : String(v);
  });
}
export const fieldsUsed = (template: unknown) => (typeof template === 'string' ? [...template.matchAll(/\{\{\s*([\w]+)\s*\}\}/g)].map((m) => m[1]) : []);

async function activeMembers(orgId: string, ids: string[]): Promise<string[]> {
  const valid = [...new Set(ids)].filter((id) => mongoose.isValidObjectId(id));
  const members = await OrganizationMember.find({ organization: orgId, user: { $in: valid }, status: 'active' }).distinct('user');
  return (await User.find({ _id: { $in: members }, enabled: { $ne: false }, isServiceAccount: { $ne: true } }).distinct('_id')).map(String);
}

/** People named as user:<id>, field:<event field>, role:<id> or oncall:<monitor project id>. */
export async function peopleOf(orgId: string, refs: unknown, facts: Facts, api: AtriumApi | null): Promise<string[]> {
  const ids: string[] = [];
  for (const ref of (Array.isArray(refs) ? refs : [refs]).map(text).filter(Boolean)) {
    const [kind, value] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
    if (kind === 'user') ids.push(value);
    else if (kind === 'field') ids.push(idOf(facts[value]));
    else if (kind === 'role' && mongoose.isValidObjectId(value)) ids.push(...(await User.find({ roleId: value }).distinct('_id')).map(String));
    else if (kind === 'oncall' && api) {
      const duty = await api.get<{ current: { userId: string } | null }>(`/monitor/projects/${encodeURIComponent(value)}/on-call`);
      if (duty.current) ids.push(duty.current.userId);
    }
  }
  return activeMembers(orgId, ids);
}
async function onePerson(c: ActionContext, key: string): Promise<string | undefined> {
  if (!text(c.params[key])) return undefined;
  const [id] = await peopleOf(c.orgId, c.params[key], c.facts, c.api);
  if (!id) throw new StepError('The person chosen for this step is not set on the record, or is no longer an active member');
  return id;
}
async function namesOf(ids: string[]) {
  return (await User.find({ _id: { $in: ids } }).select('name').lean()).map((u) => u.name).join(', ');
}

/** The project a step works in: a chosen one, or the one the event is about. */
export const projectOf = (params: Record<string, unknown>, facts: Facts) => (params.project === 'field:projectId' ? text(facts.projectId) : text(params.project));

const who = (key: string, label: string, required = false): ParamDef => ({ key, label, type: 'person', required });
const PRIORITY = ['low', 'medium', 'high', 'urgent'].map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) }));
const dealAccess = [T.CRM.DEAL.READ, T.CRM.DEAL.UPDATE, T.CRM.SCOPE.ALL];
const ticketAccess = [T.SERVICE.TICKET.READ, T.SERVICE.TICKET.UPDATE];
const hrEmployee = [T.HR.SCOPE.ALL];

export const ACTIONS: ActionDef[] = [
  {
    key: 'notify',
    label: 'Notify people',
    group: 'Messages',
    needs: [],
    params: [
      { key: 'people', label: 'Who', type: 'people', required: true },
      { key: 'title', label: 'Title', type: 'text', required: true, default: '{{title}}' },
      { key: 'body', label: 'Message', type: 'longtext' },
    ],
    describe: (p) => `Notify: "${text(p.title)}"`,
    async run(c) {
      const ids = await peopleOf(c.orgId, c.params.people, c.facts, c.api);
      if (!ids.length) throw new StepError('Nobody to notify: the people chosen are not set on the record, not on call, or no longer active');
      await Promise.all(ids.map((userId) => notifyUser({ userId, eventKey: 'system_alert', title: text(c.params.title) || c.name, body: text(c.params.body), link: c.link, metadata: { automationRunId: c.runId } })));
      return { message: `Notified ${await namesOf(ids)}` };
    },
  },
  {
    key: 'webhook',
    label: 'Call a webhook',
    group: 'Messages',
    needs: [],
    repeatable: true,
    params: [
      { key: 'url', label: 'Address', type: 'url', required: true, help: "Also works with incoming webhooks of Slack and Microsoft Teams. It receives the message and the record's fields." },
      { key: 'text', label: 'Message', type: 'longtext', default: '{{title}}' },
      { key: 'secret', label: 'Signing secret', type: 'secret', help: 'Optional. Signs the body in the X-TaskFlow-Signature header.' },
    ],
    describe: (p) => `Call ${hostOf(p.url)}`,
    async run(c) {
      let url: string;
      try {
        url = assertSafeOutboundUrl(text(c.params.url), 'Webhook address');
      } catch (err) {
        throw new StepError(err instanceof Error ? err.message : 'This address cannot be called');
      }
      const body = JSON.stringify({ text: text(c.params.text), automation: c.name, record: c.title, facts: c.facts, runId: c.runId });
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Atrium-Delivery': `${c.runId}:${c.stepId}` };
      if (text(c.params.secret)) headers['X-TaskFlow-Signature'] = crypto.createHmac('sha256', text(c.params.secret)).update(body).digest('hex');
      const res = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new AtriumApiError(res.status, `The webhook answered ${res.status}`);
      return { message: `Called ${hostOf(url)}` };
    },
  },
  {
    key: 'approval',
    label: 'Ask for approval before going on',
    group: 'Control',
    needs: [],
    params: [{ key: 'question', label: 'What is being asked', type: 'text', required: true, default: '{{title}}' }],
    describe: (p) => `Ask for approval: "${text(p.question)}". The steps after it wait for the answer`,
    async run(c) {
      const { submitForApproval } = await import('../approvals/approvals.service');
      const req = await submitForApproval(c.orgId, 'automation', c.runId, '');
      return { message: 'Waiting for approval', link: `/approvals?request=${String(req._id)}`, waitFor: 'approval' };
    },
  },
  {
    key: 'create_issue',
    label: 'Create a task or issue',
    group: 'Projects',
    needs: [],
    projectNeeds: [PROJECT_PERMISSIONS.ISSUE.ISSUE.CREATE],
    params: [
      { key: 'project', label: 'Project', type: 'project', required: true },
      { key: 'title', label: 'Title', type: 'text', required: true, default: '{{title}}' },
      { key: 'description', label: 'Description', type: 'longtext' },
      { key: 'type', label: 'Type', type: 'text', help: 'A type of that project. Empty: its usual one.' },
      { key: 'priority', label: 'Priority', type: 'text', help: 'A priority of that project.' },
      who('assignee', 'Assign to'),
      { key: 'dueInDays', label: 'Due in (days)', type: 'number' },
    ],
    describe: (p) => `Create an issue: "${text(p.title)}"`,
    async run(c) {
      const p = c.params;
      const project = projectOf(p, c.facts);
      if (!project) throw new StepError('This record has no project to create the issue in');
      const made = await c.api.post<{ _id: string; key?: string }>('/issues', {
        project,
        title: text(p.title),
        ...(text(p.description) ? { description: text(p.description) } : {}),
        ...(text(p.type) ? { type: text(p.type) } : {}),
        ...(text(p.priority) ? { priority: text(p.priority) } : {}),
        ...(text(p.assignee) ? { assignee: await onePerson(c, 'assignee') } : {}),
        ...(text(p.dueInDays) ? { dueDate: day(p.dueInDays) } : {}),
      });
      return { message: `Created ${made.key ?? 'the issue'}`, link: `/projects/${project}/issues/${made.key ?? made._id}` };
    },
  },
  {
    key: 'update_issue',
    label: 'Change the issue',
    group: 'Projects',
    about: ['issueId'],
    needs: [],
    projectNeeds: [PROJECT_PERMISSIONS.ISSUE.ISSUE.UPDATE],
    repeatable: true,
    params: [{ key: 'status', label: 'Status', type: 'text' }, { key: 'priority', label: 'Priority', type: 'text' }, who('assignee', 'Assign to')],
    describe: (p) => `Change the issue${text(p.status) ? `, status ${text(p.status)}` : ''}${text(p.priority) ? `, priority ${text(p.priority)}` : ''}${text(p.assignee) ? ', assignee' : ''}`,
    async run(c) {
      const change = { ...(text(c.params.status) ? { status: text(c.params.status) } : {}), ...(text(c.params.priority) ? { priority: text(c.params.priority) } : {}), ...(text(c.params.assignee) ? { assignee: await onePerson(c, 'assignee') } : {}) };
      if (!Object.keys(change).length) throw new StepError('Choose what to change on the issue');
      await c.api.patch(`/issues/${c.facts.issueId}`, change);
      return { message: 'Changed the issue', link: c.link };
    },
  },
  {
    key: 'create_demand',
    label: 'Ask for people (resource demand)',
    group: 'Projects',
    needs: [T.RESOURCES.FORECAST.MANAGE],
    params: [
      { key: 'title', label: 'Title', type: 'text', required: true, default: 'Team for {{title}}' },
      { key: 'hours', label: 'Hours', type: 'text', required: true, help: 'A number or a field, such as {{quoteHours}}.' },
      { key: 'role', label: 'Role needed', type: 'text' },
      { key: 'startInDays', label: 'Starts in (days)', type: 'number', default: 7 },
      { key: 'lastsDays', label: 'For (days)', type: 'number', required: true, default: 60 },
      { key: 'priority', label: 'Priority', type: 'choice', options: PRIORITY.slice(0, 3), default: 'medium' },
    ],
    describe: (p) => `Ask for ${text(p.hours) || 'no'} hours: "${text(p.title)}"`,
    async run(c) {
      const hours = Number(c.params.hours);
      if (!(hours > 0)) throw new StepError('There are no hours to ask for. A quotation counts its hourly lines.');
      const start = Number(c.params.startInDays) || 0;
      await c.api.post('/resources/demands', {
        title: text(c.params.title),
        hoursNeeded: hours,
        ...(text(c.params.role) ? { roleLabel: text(c.params.role) } : {}),
        ...(text(c.facts.projectId) ? { projectId: c.facts.projectId } : {}),
        periodStart: day(start),
        periodEnd: day(start + (Number(c.params.lastsDays) || 1)),
        priority: text(c.params.priority) || 'medium',
      });
      return { message: `Asked for ${hours} hours`, link: '/resources/forecast' };
    },
  },
  {
    key: 'start_handover',
    label: 'Start the handover to delivery',
    group: 'Customers',
    about: ['dealId'],
    needs: dealAccess,
    repeatable: true,
    params: [who('pm', 'Project manager who takes over')],
    describe: () => 'Start the handover of the deal',
    async run(c) {
      const path = `/crm/deals/${c.facts.dealId}/handover`;
      const pm = await onePerson(c, 'pm');
      const h = await c.api.get<{ _id?: string } | null>(path);
      if (pm) await c.api.patch(path, { pmUserId: pm });
      else if (!h) throw new StepError('A handover starts when the deal is won');
      return { message: pm ? `Handover started, to ${await namesOf([pm])}` : 'Handover started', link: `/crm/deals/${c.facts.dealId}` };
    },
  },
  {
    key: 'follow_up',
    label: 'Create a customer task or follow-up',
    group: 'Customers',
    about: ['leadId', 'dealId', 'ticketId', 'accountId'],
    needs: [T.CRM.ACTIVITY.CREATE],
    params: [
      { key: 'kind', label: 'Kind', type: 'choice', options: [{ value: 'task', label: 'Task' }, { value: 'follow_up', label: 'Follow-up' }, { value: 'call', label: 'Call' }], default: 'task' },
      { key: 'subject', label: 'Subject', type: 'text', required: true, default: '{{title}}' },
      { key: 'body', label: 'Details', type: 'longtext' },
      who('assignee', 'For', true),
      { key: 'dueInDays', label: 'Due in (days)', type: 'number', default: 1 },
    ],
    describe: (p) => `Create a ${text(p.kind) === 'task' ? 'task' : text(p.kind).replace('_', '-') || 'task'}: "${text(p.subject)}"`,
    async run(c) {
      const on = (['lead', 'deal', 'ticket', 'account'] as const).find((k) => text(c.facts[`${k}Id`]));
      if (!on) throw new StepError('This record has no customer, deal, lead or ticket to put the task on');
      const assigneeId = await onePerson(c, 'assignee');
      await c.api.post('/crm/activities', {
        type: text(c.params.kind) || 'task', subject: text(c.params.subject), body: text(c.params.body) || undefined, dueAt: new Date(Date.now() + (Number(c.params.dueInDays) || 0) * DAY).toISOString(), assigneeId, relatedType: on, relatedId: c.facts[`${on}Id`],
      });
      const page = { lead: '/crm/leads/', deal: '/crm/deals/', ticket: '/service/tickets?ticket=', account: '/crm/accounts/' }[on];
      return { message: `Created for ${await namesOf([assigneeId!])}`, link: `${page}${c.facts[`${on}Id`]}` };
    },
  },
  {
    key: 'pause_work',
    label: 'Pause new work for the customer',
    group: 'Customers',
    about: ['accountId'],
    needs: [T.CRM.ACCOUNT.UPDATE],
    repeatable: true,
    params: [{ key: 'reason', label: 'Reason', type: 'text', required: true, help: 'Shown on the customer and to whoever tries to start new work.' }],
    describe: (p) => `Pause new work for the customer: "${text(p.reason)}"`,
    async run(c) {
      if (!text(c.facts.accountId)) throw new StepError('This record has no customer');
      await c.api.post(`/crm/accounts/${c.facts.accountId}/pause-work`, { reason: text(c.params.reason) });
      return { message: `New work for ${text(c.facts.accountName) || 'the customer'} is paused`, link: `/crm/accounts/${c.facts.accountId}` };
    },
  },
  {
    key: 'resume_work',
    label: 'Allow new work for the customer again',
    group: 'Customers',
    about: ['accountId'],
    needs: [T.CRM.ACCOUNT.UPDATE],
    repeatable: true,
    params: [],
    describe: () => 'Allow new work for the customer again',
    async run(c) {
      if (!text(c.facts.accountId)) throw new StepError('This record has no customer');
      await c.api.post(`/crm/accounts/${c.facts.accountId}/resume-work`, {});
      return { message: `New work for ${text(c.facts.accountName) || 'the customer'} is allowed again`, link: `/crm/accounts/${c.facts.accountId}` };
    },
  },
  {
    key: 'escalate_ticket',
    label: 'Escalate the ticket',
    group: 'Support',
    about: ['ticketId'],
    needs: ticketAccess,
    params: [{ key: 'level', label: 'To support level', type: 'choice', options: 'supportLevels', help: 'Empty: the next level up.' }, { key: 'reason', label: 'Reason', type: 'text', required: true, default: 'The SLA is about to be missed' }],
    describe: (p) => `Escalate the ticket${text(p.level) ? ` to ${text(p.level)}` : ' one level'}`,
    async run(c) {
      // Already there (by hand, or the desk's own rule): nothing left to do.
      if (text(c.params.level) && c.facts.supportLevel === text(c.params.level)) return { message: 'The ticket is already at that level', link: c.link };
      await c.api.post(`/service/tickets/${c.facts.ticketId}/escalate`, { ...(text(c.params.level) ? { toLevel: text(c.params.level) } : {}), reason: text(c.params.reason) });
      return { message: 'Escalated the ticket', link: c.link };
    },
  },
  {
    key: 'assign_ticket',
    label: 'Assign the ticket',
    group: 'Support',
    about: ['ticketId'],
    needs: ticketAccess,
    repeatable: true,
    params: [who('assignee', 'To', true)],
    describe: () => 'Assign the ticket',
    async run(c) {
      const id = await onePerson(c, 'assignee');
      await c.api.patch(`/service/tickets/${c.facts.ticketId}`, { assigneeId: id });
      return { message: `Assigned to ${await namesOf([id!])}`, link: c.link };
    },
  },
  {
    key: 'reply_ticket',
    label: "Post in the customer's ticket",
    group: 'Support',
    about: ['ticketId'],
    needs: ticketAccess,
    params: [
      { key: 'body', label: 'Message', type: 'longtext', required: true },
      { key: 'internal', label: 'Only our team sees it', type: 'yesno', default: false, help: 'Off: it goes to the customer by the channel the ticket came from (portal, email or WhatsApp). It does not count as the first response.' },
    ],
    describe: (p) => `Post ${p.internal ? 'an internal note' : 'to the customer'}: "${text(p.body).slice(0, 120)}"`,
    async run(c) {
      const internal = c.params.internal === true;
      if (!internal && c.facts.customerVisible === false) throw new StepError('The customer does not see this ticket, so nothing was posted');
      await c.api.post(`/service/tickets/${c.facts.ticketId}/comments`, { body: text(c.params.body), internal });
      return { message: internal ? 'Added an internal note' : 'Posted to the customer', link: c.link };
    },
  },
  {
    key: 'request_account',
    label: 'Ask for an account for the employee',
    group: 'People',
    about: ['employeeId'],
    needs: [T.HR.EMPLOYEE.UPDATE, ...hrEmployee],
    repeatable: true,
    params: [{ key: 'role', label: 'Suggested role', type: 'choice', options: 'roles' }],
    describe: () => 'Ask whoever adds users for an account',
    async run(c) {
      const r = await c.api.post<{ state: string }>(`/hrms/employees/${c.facts.employeeId}/account-request`, text(c.params.role) ? { roleId: text(c.params.role) } : {});
      return { message: r.state === 'has_account' ? 'They already have an account' : r.state === 'pending' ? 'An account was already asked for' : 'Asked for an account', link: c.link };
    },
  },
  {
    key: 'add_to_team_projects',
    label: "Invite the employee to their teams' projects",
    group: 'People',
    about: ['employeeId'],
    needs: [T.RESOURCES.ALLOCATION.READ],
    repeatable: true,
    params: [],
    describe: () => "Invite them to their teams' projects, with the designation that fits their job title. Waits until they have an account and a team",
    async run(c) {
      const person = idOf(c.facts.employee);
      if (!person) return { message: 'Waiting until they have an account', waitMinutes: 60 };
      const teams = await c.api.get<Array<{ name: string; projects: Array<{ id: string; name: string }> }>>('/resources/teams', { userId: person });
      const projects = new Map(teams.flatMap((t) => t.projects).map((p) => [p.id, p.name]));
      if (!projects.size) return { message: teams.length ? 'Waiting until their team has a project' : 'Waiting until they are in a team', waitMinutes: 60 };
      const user = await User.findById(person).select('email').lean();
      const [invited, refused]: string[][] = [[], []];
      let already = 0;
      for (const [id, name] of projects) {
        try {
          await c.api.post(`/projects/${id}/invite`, { email: user?.email });
          invited.push(name);
        } catch (err) {
          if (err instanceof AtriumApiError && err.status === 409) already++;
          else if (err instanceof AtriumApiError && err.status < 500) refused.push(`${name} (${err.message})`);
          else throw err;
        }
      }
      if (refused.length) throw new StepError(`${invited.length ? `Invited to ${invited.join(', ')}. ` : ''}Not invited to ${refused.join(', ')}`);
      return { message: invited.length ? `Invited to ${invited.join(', ')}${already ? `; already in ${already}` : ''}` : 'Already in all of their projects', link: c.link };
    },
  },
  {
    key: 'assign_training',
    label: 'Assign a training',
    group: 'People',
    about: ['employeeId'],
    needs: [T.HR.TRAINING.MANAGE, ...hrEmployee],
    repeatable: true,
    params: [{ key: 'training', label: 'Training', type: 'choice', options: 'trainings', required: true }],
    describe: () => 'Assign a training',
    async run(c) {
      const t = await c.api.post<{ title: string }>(`/hrms/trainings/${encodeURIComponent(text(c.params.training))}/assign`, { employeeId: c.facts.employeeId });
      return { message: `Assigned ${t.title}`, link: '/hrms/training' };
    },
  },
  {
    key: 'start_checklist',
    label: 'Start a checklist',
    group: 'People',
    about: ['employeeId'],
    needs: [T.HR.ONBOARDING.MANAGE, ...hrEmployee],
    params: [{ key: 'template', label: 'Checklist', type: 'choice', options: 'checklists', required: true }],
    describe: () => 'Start a checklist',
    async run(c) {
      await c.api.post('/hrms/checklists', { employeeId: c.facts.employeeId, templateId: text(c.params.template) });
      return { message: 'Started the checklist', link: '/hrms/onboarding' };
    },
  },
];

function hostOf(url: unknown) {
  try {
    return new URL(text(url)).host;
  } catch {
    return 'a webhook';
  }
}

export const actionDef = (key: string) => ACTIONS.find((a) => a.key === key);

/** Templates filled in; references to people and lists are left as they are. */
export function fillParams(def: ActionDef, params: Record<string, unknown>, facts: Facts): Record<string, unknown> {
  return Object.fromEntries(def.params.map((p) => [p.key, ['text', 'longtext', 'number', 'url'].includes(p.type) ? fill(params[p.key], facts) : params[p.key]]));
}
