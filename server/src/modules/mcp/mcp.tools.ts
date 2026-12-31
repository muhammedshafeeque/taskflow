import { linkTypeSeenFrom } from '../../shared/constants/issueLinkTypes';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { htmlToText } from '../docs/docPages.service';
import { AtriumApi, AtriumApiError } from './mcp.api';
import { catalogFor, describeInputs, isBlockedPath, matchEntry, type CatalogEntry } from './apiCatalog';
import { EditError, applyEdits, isHtmlContent, outlineOf, type EditPlan } from './contentEdits';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { PRODUCT_NAME } from '../../config/brand';

/** Who the MCP session acts as. Everything else is fetched through the API with their token. */
export interface McpContext {
  api: AtriumApi;
  user: { id: string; name: string; email: string; role: string; permissions: string[] };
  workspace: { id: string; name?: string } | null;
  readOnly: boolean;
}

type Paginated<T> = { data: T[]; total: number; page: number; limit: number; totalPages: number };
type Ref = { _id?: string; id?: string; name?: string; key?: string; email?: string; title?: string; status?: string } | string | null | undefined;
type RawIssue = {
  _id: string;
  key?: string;
  title: string;
  description?: string;
  type?: string;
  status?: string;
  priority?: string;
  assignee?: Ref;
  reporter?: Ref;
  project?: Ref;
  sprint?: Ref;
  parent?: Ref;
  milestone?: Ref;
  labels?: string[];
  dueDate?: string;
  startDate?: string;
  storyPoints?: number;
  timeEstimateMinutes?: number;
  createdAt?: string;
  updatedAt?: string;
};

const OBJECT_ID = /^[a-f0-9]{24}$/i;
const ISSUE_KEY = /^[A-Z][A-Z0-9]{0,9}-\d+$/i;
const MAX_TEXT = 12_000;

function refName(r: Ref) {
  if (!r || typeof r === 'string') return undefined;
  return r.name ?? r.title ?? r.key;
}

function refId(r: Ref) {
  if (!r) return undefined;
  return typeof r === 'string' ? r : (r._id ?? r.id);
}

function clip(text: string, max = MAX_TEXT) {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated, ${text.length - max} more characters)` : text;
}

function issueSummary(i: RawIssue) {
  return {
    id: i._id,
    key: i.key,
    title: i.title,
    type: i.type,
    status: i.status,
    priority: i.priority,
    assignee: refName(i.assignee) ?? null,
    project: typeof i.project === 'object' && i.project ? { id: refId(i.project), key: i.project.key, name: i.project.name } : refId(i.project),
    sprint: refName(i.sprint) ?? null,
    labels: i.labels?.length ? i.labels : undefined,
    dueDate: i.dueDate ?? undefined,
    storyPoints: i.storyPoints ?? undefined,
    updatedAt: i.updatedAt,
  };
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Runs a tool body and turns API refusals into a readable tool error instead of a protocol error. */
function run<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return ok(await fn(args));
    } catch (err) {
      if (err instanceof AtriumApiError) {
        const why = err.status === 403 ? `You do not have permission for this in ${PRODUCT_NAME}` : err.status === 404 ? 'Not found, or not visible to you' : `${PRODUCT_NAME} refused the request`;
        return fail(`${why} (${err.status}): ${err.message}`);
      }
      return fail(err instanceof Error ? err.message : 'Unexpected error');
    }
  };
}

type ProjectRow = { _id: string; key: string; name: string; description?: string; status?: string; lead?: Ref; archived?: boolean };

/** Every project the user is on in the active workspace (the API pages at most 100 at a time). Archived projects
 *  (AUT-122) only with `archived: 'include'` or `'only'`. */
/** api_endpoints shows body and query fields only when this few endpoints match. */
const FIELD_LIST_MAX = 30;

async function allProjects(api: AtriumApi, max = 2000, archived: 'exclude' | 'include' | 'only' = 'exclude', search?: string): Promise<{ total: number; data: ProjectRow[] }> {
  const data: ProjectRow[] = [];
  let total = 0;
  for (let page = 1; data.length < max; page += 1) {
    // The light shape (AUT-284): full project config for 100 projects ran past what one answer can hold.
    const res = await api.get<Paginated<ProjectRow>>('/projects', { page, limit: 100, archived, fields: 'summary', ...(search?.trim() ? { q: search.trim() } : {}) });
    total = res.total;
    data.push(...res.data);
    if (page >= res.totalPages || !res.data.length) break;
  }
  return { total, data };
}

/** Accepts a project id or key and returns the id, using only projects the user can see. */
async function resolveProject(api: AtriumApi, idOrKey: string) {
  if (OBJECT_ID.test(idOrKey)) return idOrKey;
  const wanted = idOrKey.trim().toLowerCase();
  // Archived projects can still be read and searched by key.
  const { data } = await allProjects(api, 2000, 'include');
  const hit = data.find((p) => p.key.toLowerCase() === wanted) ?? data.find((p) => p.name.toLowerCase() === wanted);
  if (!hit) throw new Error(`No project "${idOrKey}" among the projects you can access. Use list_projects to see them.`);
  return hit._id;
}

/** Accepts an issue id or key (e.g. APP-12) and returns the issue id. */
async function resolveIssue(api: AtriumApi, idOrKey: string) {
  const ref = idOrKey.trim();
  if (OBJECT_ID.test(ref)) return ref;
  if (!ISSUE_KEY.test(ref)) throw new Error('Give an issue key like APP-12 or an issue id');
  // Exact key match within the user's projects in this workspace (a text search can rank APP-120 or another
  // workspace's APP-12 first).
  const found = await api.get<Paginated<RawIssue>>('/issues/jql', { jql: `key = ${ref.toUpperCase()}`, page: 1, limit: 5 });
  const wanted = ref.toUpperCase();
  // An issue moved to another project keeps answering to its old key (AUT-125).
  const hit =
    found.data.find((i) => i.key?.toUpperCase() === wanted) ??
    found.data.find((i) => (i as { previousKeys?: Array<{ key: string }> }).previousKeys?.some((p) => p.key === wanted));
  if (!hit) throw new Error(`Issue ${wanted} was not found among the issues you can access`);
  return hit._id;
}

/** What to say instead of silently returning nothing when one part of a record can't be read. */
function unavailable(err: unknown) {
  if (err instanceof AtriumApiError) return err.status === 403 ? 'not permitted for you in this project' : `unavailable (${err.status}): ${err.message}`;
  return 'unavailable';
}

const RECORD_TYPES = [
  'lead',
  'deal',
  'quote',
  'contract',
  'account',
  'customer',
  'project',
  'issue',
  'invoice',
  'ticket',
  'employee',
  'asset',
  'purchase_order',
  'ci',
] as const;
type RecordType = (typeof RECORD_TYPES)[number];
type RecordSummary = { type: RecordType; id: string; title: string; subtitle?: string; status?: string; link: string };
type GraphEdge = { linkId?: string; source: 'link' | 'field'; relation: string; direction: 'out' | 'in'; note?: string; record: RecordSummary };

const recordType = z.enum(RECORD_TYPES);
const recordRef = z
  .string()
  .describe('Record id, an issue key (APP-12), a project key, or a name / number to look up (e.g. an invoice number)');

/** Accepts an id, a project or issue key, or a name/number that matches exactly one record of that type. */
async function resolveRecord(api: AtriumApi, type: RecordType, ref: string): Promise<string> {
  if (OBJECT_ID.test(ref)) return ref;
  if (type === 'project') return resolveProject(api, ref);
  if (type === 'issue') return resolveIssue(api, ref);
  const { records } = await api.get<{ records: RecordSummary[] }>('/links/search', { type, q: ref });
  const exact = records.filter((r) => r.title.toLowerCase() === ref.toLowerCase() || r.title.toLowerCase().startsWith(`${ref.toLowerCase()} ·`));
  const pick = exact.length === 1 ? exact : records;
  if (pick.length === 1) return pick[0].id;
  if (!pick.length) throw new Error(`No ${type} matching "${ref}" that you can access. Use find_records to search.`);
  throw new Error(`"${ref}" matches several ${type} records: ${pick.slice(0, 5).map((r) => `${r.title} (${r.id})`).join('; ')}. Pass the id.`);
}

/** Some list endpoints return an array, others a page object. */
function asList<T>(v: T[] | { data?: T[] } | null | undefined): T[] {
  if (Array.isArray(v)) return v;
  return v?.data ?? [];
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** An API path as given by an assistant, relative to /api and without its query string. Throws on anything odd or off limits. */
export function cleanApiPath(path: string): string {
  let clean = path.trim().replace(/^https?:\/\/[^/]+/i, '').replace(/^\/api(?=\/)/, '').split('?')[0];
  if (!clean.startsWith('/')) clean = `/${clean}`;
  if (clean.includes('..') || clean.includes('//') || /%2e|%2f/i.test(clean)) throw new Error('Invalid path');
  if (isBlockedPath(clean)) throw new Error('That area is not available to AI assistants (credentials, sign-in, internal and portal endpoints).');
  return clean;
}

/** Call one endpoint of the catalogue as the user: only what their role lists, and Atrium checks the call again. */
export async function callAtrium(
  ctx: McpContext,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  query?: Record<string, string | number | boolean>,
  body?: Record<string, unknown>
): Promise<unknown> {
  const clean = cleanApiPath(path);
  if (ctx.readOnly && method !== 'GET') throw new Error('This token is read-only, so only GET requests are allowed.');
  if (!matchEntry(await catalogFor(ctx.user), method, clean)) {
    throw new Error(`${method} ${clean} is not an endpoint you can use. Check api_endpoints for what is available to you.`);
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) qs.set(k, String(v));
  const full = qs.toString() ? `${clean}?${qs}` : clean;
  return ctx.api.request(method, full, method === 'GET' || method === 'DELETE' ? undefined : (body ?? {}));
}

export type ToolConfig = {
  title: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
};

type MeetingData = {
  id: string;
  title: string;
  date: string;
  kind: string;
  attendees: string[];
  projects: Array<{ id: string; key: string }>;
  projectDetails: Array<{ members: Array<{ id: string; name: string }> }>;
  spaces: Array<{ id: string; key: string }>;
  items: Array<{
    id: string; kind: string; title: string; detail: string; confidence: string; personText: string; personId: string | null; personChoices: unknown[]; dueDate: string | null; projectId: string | null; issueType: string | null;
    priority: string | null; recordTitle: string | null; spaceId: string | null; duplicates: Array<{ key?: string; title: string }>; status: string; error: string | null; blocked: { why: string } | null; result: unknown;
  }>;
};
function meetingView(m: MeetingData) {
  const people = new Map(m.projectDetails.flatMap((p) => p.members).map((p) => [p.id, p.name]));
  return {
    meeting: m.id, title: m.title, date: m.date, kind: m.kind, attendees: m.attendees,
    items: m.items.map((i) => ({
      id: i.id, kind: i.kind, title: i.title, detail: clip(i.detail, 1500), status: i.status, confidence: i.confidence,
      owner: i.personId ? { id: i.personId, name: people.get(i.personId) ?? i.personText } : i.personText ? { unclear: i.personText, choices: i.personChoices } : undefined,
      due: i.dueDate ?? undefined, project: m.projects.find((p) => p.id === i.projectId)?.key, type: i.issueType ?? undefined, priority: i.priority ?? undefined, about: i.recordTitle ?? undefined,
      space: m.spaces.find((s) => s.id === i.spaceId)?.key, possibleDuplicates: i.duplicates.length ? i.duplicates.map((d) => `${d.key ?? ''} ${d.title}`.trim()) : undefined,
      cannotCreate: i.blocked?.why, error: i.error ?? undefined, created: i.result ?? undefined,
    })),
  };
}

export function registerTools(server: McpServer, ctx: McpContext) {
  const { api } = ctx;
  // The SDK's generic registerTool signature makes the compiler infer every schema deeply (and run out of memory),
  // so tools are registered through this narrower view of the same method.
  const tool = <A>(name: string, config: ToolConfig, handler: (args: A) => Promise<CallToolResult>) =>
    (server as unknown as { registerTool: (n: string, c: ToolConfig, h: (args: A) => Promise<CallToolResult>) => void }).registerTool(name, config, handler);
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  // ── Context ────────────────────────────────────────────────────────────────

  tool(
    'whoami',
    {
      title: 'Who am I',
      description: `The ${PRODUCT_NAME} user this connection acts as, their active workspace, and whether the token is read-only. Call this first if unsure what you can access.`,
      inputSchema: {},
      annotations: read,
    },
    run(async () => ({
      user: { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email },
      workspace: ctx.workspace,
      readOnly: ctx.readOnly,
      permissionCount: ctx.user.permissions.length,
      note: `Every tool sees only the projects, issues, docs and resources this user can see in ${PRODUCT_NAME}.`,
    }))
  );

  tool(
    'my_work',
    {
      title: 'My work',
      description: 'Work assigned to the current user across their projects: open issues, overdue and due-soon items.',
      inputSchema: {},
      annotations: read,
    },
    run(async () => api.get('/me/work'))
  );

  tool(
    'my_agenda',
    {
      title: 'My agenda',
      description: "The current user's calendar events for the next few days.",
      inputSchema: { days: z.number().int().min(1).max(31).optional().describe('How many days ahead (default 7)') },
      annotations: read,
    },
    run(async ({ days }: { days?: number }) => api.get('/me/agenda', { days }))
  );

  // ── Projects ───────────────────────────────────────────────────────────────

  tool(
    'list_projects',
    {
      title: 'List projects',
      description: 'Projects the current user is a member of in the active workspace. Archived projects (read-only) are left out unless includeArchived is set.',
      inputSchema: {
        limit: z.number().int().min(1).max(2000).optional().describe('Most projects to return (default 100)'),
        includeArchived: z.boolean().optional().describe('Also list archived projects (default false)'),
        search: z.string().max(100).optional().describe('Only projects whose name or key contains this text'),
      },
      annotations: read,
    },
    run(async ({ limit, includeArchived, search }: { limit?: number; includeArchived?: boolean; search?: string }) => {
      const page = await allProjects(api, limit ?? 100, includeArchived ? 'include' : 'exclude', search);
      return {
        total: page.total,
        projects: page.data.slice(0, limit ?? 100).map((p) => ({ id: p._id, key: p.key, name: p.name, status: p.status, archived: p.archived || undefined, lead: refName(p.lead), description: p.description ? clip(p.description, 300) : undefined })),
      };
    })
  );

  tool(
    'get_project',
    {
      title: 'Get project',
      description: 'Details of one project, including its statuses, issue types and priorities.',
      inputSchema: { project: z.string().describe('Project id or key, e.g. APP') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => api.get(`/projects/${await resolveProject(api, project)}`))
  );

  tool(
    'list_project_members',
    {
      title: 'List project members',
      description: 'People on a project (useful to find an assignee id).',
      inputSchema: { project: z.string().describe('Project id or key') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => {
      const members = await api.get<Array<{ user?: Ref; designation?: Ref }>>(`/projects/${await resolveProject(api, project)}/members`);
      return members.map((m) => ({ userId: refId(m.user), name: refName(m.user), email: typeof m.user === 'object' ? m.user?.email : undefined, designation: refName(m.designation) }));
    })
  );

  tool(
    'list_sprints',
    {
      title: 'List sprints',
      description: "A project's sprints (planned, active and completed) and the Scrum board each one runs on.",
      inputSchema: { project: z.string().describe('Project id or key') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => {
      const res = await api.get<Paginated<{ _id: string; name: string; status: string; goal?: string; goalOutcome?: string | null; startDate?: string; endDate?: string; board?: Ref }>>('/sprints', { project: await resolveProject(api, project), limit: 100 });
      return {
        total: res.total,
        sprints: res.data.map((sp) => ({ id: sp._id, name: sp.name, status: sp.status, goal: sp.goal || undefined, goalOutcome: sp.goalOutcome ?? undefined, startDate: sp.startDate, endDate: sp.endDate, board: refName(sp.board), boardId: refId(sp.board) })),
      };
    })
  );

  tool(
    'list_boards',
    {
      title: 'List boards',
      description: "A project's boards (Scrum and Kanban), with each board's sprint count, its active sprint, column work-in-progress limits and default swimlanes.",
      inputSchema: { project: z.string().describe('Project id or key') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => {
      type BoardRow = {
        _id: string;
        name: string;
        type: string;
        swimlane?: string;
        sprintCount?: number;
        activeSprint?: { _id: string; name: string } | null;
        columns?: Array<{ name: string; wipMin?: number | null; wipMax?: number | null }>;
      };
      const res = await api.get<Paginated<BoardRow>>('/boards', { project: await resolveProject(api, project), limit: 100 });
      return res.data.map((b) => ({
        id: b._id,
        name: b.name,
        type: b.type,
        sprints: b.type === 'Scrum' ? b.sprintCount ?? 0 : undefined,
        activeSprint: b.activeSprint ? { id: b.activeSprint._id, name: b.activeSprint.name } : null,
        columns: b.columns?.map((c) => c.name),
        // Work-in-progress limits per column, where set (AUT-124).
        wipLimits: b.columns
          ?.filter((c) => c.wipMin != null || c.wipMax != null)
          .map((c) => ({ column: c.name, min: c.wipMin ?? undefined, max: c.wipMax ?? undefined })),
        swimlanes: b.swimlane && b.swimlane !== 'none' ? b.swimlane : undefined,
      }));
    })
  );

  tool(
    'project_overview',
    {
      title: 'Project / portfolio overview',
      description: 'Delivery insights: health, completion, overdue work, workload. Omit project for all of your projects.',
      inputSchema: { project: z.string().optional().describe('Project id or key; omit for every project you are on') },
      annotations: read,
    },
    run(async ({ project }: { project?: string }) => api.get('/dashboard/overview', { projectId: project ? await resolveProject(api, project) : undefined }))
  );

  tool(
    'get_project_plan',
    {
      title: 'Project schedule and budget',
      description:
        "A project's start and target end dates, phase and budget (hours and money) against actuals: logged hours, burn %, remaining estimate, forecast finish, whether it is late or over budget, and the change history with reasons. Labour cost only when the user may see cost.",
      inputSchema: { project: z.string().describe('Project id or key') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => api.get(`/projects/${await resolveProject(api, project)}/plan`))
  );

  tool(
    'update_project_plan',
    {
      title: 'Set a project schedule, phase or budget',
      description:
        "Set or change a project's start date, target end date, phase (one of the workspace's phases, see get_project_plan) or budget in hours and/or money with a currency. Changing dates or a budget that is already set needs a reason, which is recorded. Pass null to clear a field. Ask the user before changing it.",
      inputSchema: {
        project: z.string().describe('Project id or key'),
        startDate: z.string().nullable().optional().describe('YYYY-MM-DD'),
        targetEndDate: z.string().nullable().optional().describe('YYYY-MM-DD'),
        phase: z.string().nullable().optional(),
        budgetHours: z.number().min(0).nullable().optional(),
        budgetAmount: z.number().min(0).nullable().optional(),
        budgetCurrency: z.string().nullable().optional().describe('3-letter code, e.g. USD'),
        reason: z.string().max(500).optional().describe('Why the dates or budget change'),
      },
      annotations: write,
    },
    run(async ({ project, ...fields }: { project: string } & Record<string, unknown>) => {
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).filter((k) => k !== 'reason').length) throw new Error('Nothing to change');
      return api.patch(`/projects/${await resolveProject(api, project)}/plan`, body);
    })
  );

  tool(
    'flow_report',
    {
      title: 'Kanban flow report',
      description:
        "How work flows in a project or one of its boards over a date range: issues per status per day (cumulative flow), cycle and lead time percentiles, weekly throughput and ageing work in progress. Filter by type, label or assignee.",
      inputSchema: {
        project: z.string().describe('Project id or key'),
        from: z.string().optional().describe('YYYY-MM-DD, default 90 days ago'),
        to: z.string().optional().describe('YYYY-MM-DD, default today'),
        board: z.string().optional().describe('Board id from list_boards'),
        type: z.array(z.string()).optional(),
        label: z.array(z.string()).optional(),
        assignee: z.array(z.string()).optional().describe('User ids, or "unassigned"'),
        includeDaily: z.boolean().optional().describe('Include the per-day cumulative flow counts (default false: only the first and last day)'),
      },
      annotations: read,
    },
    run(async ({ project, includeDaily, type, label, assignee, ...rest }: { project: string; includeDaily?: boolean; type?: string[]; label?: string[]; assignee?: string[] } & Record<string, unknown>) => {
      const q: Record<string, string | undefined> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
      if (type?.length) q.type = type.join(',');
      if (label?.length) q.label = label.join(',');
      if (assignee?.length) q.assignee = assignee.join(',');
      const r = await api.get<{ cumulativeFlow: unknown[]; finished: unknown[] } & Record<string, unknown>>(`/projects/${await resolveProject(api, project)}/flow-report`, q);
      const cfd = r.cumulativeFlow;
      return { ...r, cumulativeFlow: includeDaily ? cfd : [cfd[0], cfd[cfd.length - 1]].filter(Boolean), finished: r.finished.slice(-100) };
    })
  );

  tool(
    'list_issue_templates',
    {
      title: 'List issue templates',
      description: "A project's issue templates: which issue type each is for, whether it is that type's default, and what it fills in.",
      inputSchema: { project: z.string().describe('Project id or key') },
      annotations: read,
    },
    run(async ({ project }: { project: string }) => {
      type Tpl = { _id: string; name: string; issueType: string | null; isDefault: boolean; title?: string; description?: string; checklist?: string[]; labels?: string[]; priority?: string | null };
      const rows = await api.get<Tpl[]>(`/projects/${await resolveProject(api, project)}/issue-templates`);
      return rows.map((r) => ({
        id: r._id,
        name: r.name,
        issueType: r.issueType ?? 'any',
        isDefault: r.isDefault || undefined,
        title: r.title || undefined,
        description: r.description ? clip(r.description, 1000) : undefined,
        checklist: r.checklist?.length ? r.checklist : undefined,
        labels: r.labels?.length ? r.labels : undefined,
        priority: r.priority || undefined,
      }));
    })
  );

  // ── Issues ─────────────────────────────────────────────────────────────────

  tool(
    'search_issues',
    {
      title: 'Search issues',
      description:
        'Find issues the user can see. `text` is a free-text search of the issue key, title, description and comments (comments only where the user may read them), ' +
        'with title and key matches listed first on each page; without `project` it searches all their projects. ' +
        '`text` combines with every filter (project, status, type, assignee and the rest). `assignee: "me"` means the current user.',
      inputSchema: {
        text: z.string().optional().describe('Free text or an issue key; matches key, title, description and comments. Combines with the filters'),
        project: z.string().optional().describe('Project id or key'),
        status: z.array(z.string()).optional().describe('Status names, e.g. ["In Progress"]'),
        excludeStatus: z.array(z.string()).optional(),
        assignee: z.string().optional().describe('"me", or a user id'),
        unassigned: z.boolean().optional(),
        type: z.array(z.string()).optional(),
        priority: z.array(z.string()).optional(),
        labels: z.array(z.string()).optional(),
        sprint: z.string().optional().describe('Sprint id'),
        due: z.enum(['overdue', 'today', 'this_week']).optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: read,
    },
    run(
      async (a: {
        text?: string;
        project?: string;
        status?: string[];
        excludeStatus?: string[];
        assignee?: string;
        unassigned?: boolean;
        type?: string[];
        priority?: string[];
        labels?: string[];
        sprint?: string;
        due?: 'overdue' | 'today' | 'this_week';
        page?: number;
        limit?: number;
      }) => {
        const limit = a.limit ?? 25;
        const page = a.page ?? 1;
        // Text and filters go to the same list, so `project` and the rest narrow a text search (AUT-275), and the
        // text is matched in descriptions and comments too, not only titles (AUT-277).
        const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
        const text = a.text?.trim();
        if (text) qs.set('q', text);
        if (a.project) qs.set('project', await resolveProject(api, a.project));
        const many = (k: string, v?: string[]) => v?.forEach((x) => qs.append(k, x));
        many('status', a.status);
        many('statusExclude', a.excludeStatus);
        many('type', a.type);
        many('priority', a.priority);
        many('labels', a.labels);
        if (a.assignee) qs.set('assignee', a.assignee === 'me' ? ctx.user.id : a.assignee);
        if (a.unassigned) qs.set('unassigned', 'true');
        if (a.sprint) qs.set('sprint', a.sprint);
        if (a.due) qs.set('dueDate', a.due);
        const res = await api.request<Paginated<RawIssue>>('GET', `/issues?${qs}`);
        let rows = res.data;
        if (text) {
          // Title and key matches first on the page; description- and comment-only matches after, in list order.
          const t = text.toLowerCase();
          const inHead = (r: RawIssue) => `${r.key ?? ''} ${r.title ?? ''}`.toLowerCase().includes(t);
          rows = [...rows.filter(inHead), ...rows.filter((r) => !inHead(r))];
        }
        return { total: res.total, page: res.page, totalPages: res.totalPages, issues: rows.map(issueSummary) };
      }
    )
  );

  tool(
    'jql_search',
    {
      title: 'JQL search',
      description:
        'Search issues with a JQL-style query, e.g. `project = APP AND status != Done ORDER BY updated DESC`. ' +
        'Fields: project, status, assignee, type, priority, sprint, labels, key, text. ' +
        'Operators: =, !=, in (...), not in (...), is empty, is not empty, ~ (text). Join with AND / OR. ' +
        'assignee takes a user id or me; sprint takes a sprint id or backlog. Any other operator is rejected with an error.',
      inputSchema: { jql: z.string(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional() },
      annotations: read,
    },
    run(async ({ jql, page, limit }: { jql: string; page?: number; limit?: number }) => {
      const res = await api.get<Paginated<RawIssue>>('/issues/jql', { jql, page: page ?? 1, limit: limit ?? 25 });
      return { total: res.total, page: res.page, issues: res.data.map(issueSummary) };
    })
  );

  tool(
    'get_issue',
    {
      title: 'Get issue',
      description: 'Full details of an issue: description, people, dates, estimates, subtasks, links and recent comments.',
      inputSchema: {
        issue: z.string().describe('Issue key (APP-12) or id'),
        includeComments: z.boolean().optional().describe('Include the latest comments (default true)'),
        format: z.enum(['text', 'raw']).optional().describe('Description as plain text (default) or as stored (HTML or Markdown), to copy exact text for edit_issue_description'),
      },
      annotations: read,
    },
    run(async ({ issue, includeComments, format }: { issue: string; includeComments?: boolean; format?: 'text' | 'raw' }) => {
      const id = await resolveIssue(api, issue);
      type Link = { _id?: string; linkType?: string; relation?: string; type?: string; direction?: string; issue?: RawIssue; target?: RawIssue; source?: RawIssue };
      type Comment = { _id?: string; body: string; author?: Ref; createdAt?: string };
      // A section the user can't read is reported as such, so it isn't mistaken for "there are none".
      const gaps: Record<string, string> = {};
      const part = <T,>(name: string, p: Promise<T>, empty: T) =>
        p.catch((err: unknown) => {
          gaps[name] = unavailable(err);
          return empty;
        });
      type Time = { originalMinutes: number | null; loggedMinutes: number; remainingMinutes: number | null; overEstimate: boolean; rollup: unknown };
      const [i, subtaskRes, linkRes, commentRes, time] = await Promise.all([
        api.get<RawIssue>(`/issues/${id}`),
        part('subtasks', api.get<RawIssue[] | { data?: RawIssue[] }>(`/issues/${id}/subtasks`), []),
        part('links', api.get<Link[] | { data?: Link[] }>(`/issues/${id}/links`), []),
        includeComments === false ? Promise.resolve([]) : part('comments', api.get<Comment[] | { data?: Comment[] }>(`/issues/${id}/comments`, { limit: 100 }), []),
        part('time', api.get<Time>(`/issues/${id}/time`), null as Time | null),
      ]);
      const subtasks = asList(subtaskRes);
      const links = asList(linkRes);
      const comments = asList(commentRes);
      return {
        ...issueSummary(i),
        description: i.description ? (format === 'raw' ? clip(i.description, 40_000) : clip(htmlToText(i.description))) : '',
        descriptionFormat: i.description ? (isHtmlContent(i.description) ? 'html' : 'markdown') : undefined,
        descriptionOutline: i.description && outlineOf(i.description).length ? outlineOf(i.description) : undefined,
        updatedAt: i.updatedAt,
        reporter: refName(i.reporter),
        parent: typeof i.parent === 'object' && i.parent ? { id: refId(i.parent), key: i.parent.key, title: i.parent.title } : undefined,
        milestone: refName(i.milestone),
        startDate: i.startDate,
        timeEstimateMinutes: i.timeEstimateMinutes,
        // Original, logged and remaining time, and the roll-up over sub-tasks (AUT-127).
        time: time ?? undefined,
        createdAt: i.createdAt,
        subtasks: subtasks.map((s) => ({ key: s.key, title: s.title, status: s.status, assignee: refName(s.assignee) })),
        links: links.map((l) => {
          const other = l.issue ?? l.target ?? l.source;
          // The type as read from this issue (AUT-290): an issue blocked by APP-1 gets is_blocked_by, not blocks.
          const stored = l.linkType ?? l.type;
          return { linkId: l._id, type: l.relation ?? (stored && l.direction ? linkTypeSeenFrom(stored, l.direction === 'inbound' ? 'inbound' : 'outbound') : stored), direction: l.direction, key: other?.key, title: other?.title, status: other?.status };
        }),
        // The API lists newest first; keep the latest 15 and show them in order.
        comments: comments.slice(0, 15).reverse().map((c) => ({ id: c._id, author: refName(c.author), at: c.createdAt, text: clip(htmlToText(c.body), 2000) })),
        unavailable: Object.keys(gaps).length ? gaps : undefined,
      };
    })
  );

  tool(
    'list_work_logs',
    {
      title: 'List work logs',
      description: 'Time logged on an issue.',
      inputSchema: { issue: z.string().describe('Issue key or id') },
      annotations: read,
    },
    run(async ({ issue }: { issue: string }) => api.get(`/issues/${await resolveIssue(api, issue)}/work-logs`))
  );

  // ── Docs ───────────────────────────────────────────────────────────────────

  tool(
    'docs_list_spaces',
    {
      title: 'List doc spaces',
      description: 'Knowledge spaces the user can open, with their role in each.',
      inputSchema: { project: z.string().optional().describe('Only spaces linked to this project (id or key)') },
      annotations: read,
    },
    run(async ({ project }: { project?: string }) => {
      const spaces = await api.get<Array<{ id: string; key: string; name: string; description?: string; myRole: string; pageCount: number; homePageId: string | null; projects: Array<{ key: string }> }>>(
        '/docs/spaces',
        { projectId: project ? await resolveProject(api, project) : undefined }
      );
      return spaces.map((s) => ({ id: s.id, key: s.key, name: s.name, description: s.description, myRole: s.myRole, pages: s.pageCount, homePageId: s.homePageId, projects: s.projects.map((p) => p.key) }));
    })
  );

  tool(
    'docs_search',
    {
      title: 'Search docs',
      description: 'Search pages by title, text, label or issue key across the spaces the user can open.',
      inputSchema: {
        query: z.string().optional(),
        space: z.string().optional().describe('Space key'),
        label: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: read,
    },
    run(async ({ query, space, label, limit }: { query?: string; space?: string; label?: string; limit?: number }) => {
      const res = await api.get<{ pages: Array<{ id: string; title: string; excerpt: string; status: string; space: { key: string } | null; updatedAt: string; labels?: string[] }> }>('/docs/search', {
        q: query,
        spaceKey: space,
        label,
        limit: limit ?? 20,
      });
      return res.pages.map((p) => ({ id: p.id, title: p.title, space: p.space?.key, status: p.status, labels: p.labels, excerpt: p.excerpt, updatedAt: p.updatedAt }));
    })
  );

  tool(
    'docs_get_page',
    {
      title: 'Read a doc page',
      description:
        'Read a page with its linked issues, projects, child pages and outline (headings). Use format "html" to see the stored HTML when copying exact text for docs_edit_page.',
      inputSchema: {
        pageId: z.string(),
        format: z.enum(['text', 'html']).optional().describe('Content as plain text (default) or as stored HTML'),
      },
      annotations: read,
    },
    run(async ({ pageId, format }: { pageId: string; format?: 'text' | 'html' }) => {
      const p = await api.get<{
        id: string;
        title: string;
        content: string;
        status: string;
        version: number;
        labels: string[];
        canEdit: boolean;
        space: { key: string; name: string } | null;
        breadcrumbs: Array<{ title: string }>;
        issues: Array<{ key?: string; title?: string; status?: string }>;
        mentionedIssues: Array<{ key?: string }>;
        projects: Array<{ key: string }>;
        children: Array<{ id: string; title: string }>;
        parentId: string | null;
        commentCount?: number;
        locked?: boolean;
        updatedBy: { name?: string };
        updatedAt: string;
      }>(`/docs/pages/${encodeURIComponent(pageId)}`);
      return {
        id: p.id,
        title: p.title,
        space: p.space?.key,
        path: p.breadcrumbs.map((b) => b.title),
        status: p.status,
        version: p.version,
        labels: p.labels,
        canEdit: p.canEdit,
        updatedBy: p.updatedBy.name,
        updatedAt: p.updatedAt,
        linkedIssues: p.issues.map((i) => ({ key: i.key, title: i.title, status: i.status })),
        mentionedIssues: p.mentionedIssues.map((i) => i.key),
        projects: p.projects.map((x) => x.key),
        childPages: p.children,
        parentId: p.parentId,
        locked: p.locked,
        comments: p.commentCount,
        outline: outlineOf(p.content),
        ...(format === 'html' ? { html: clip(p.content, 80_000) } : { text: clip(htmlToText(p.content), 40_000) }),
      };
    })
  );

  tool(
    'docs_for_issue',
    {
      title: 'Docs for an issue',
      description: 'Pages linked to an issue or mentioning its key (specs, notes, designs).',
      inputSchema: { issue: z.string().describe('Issue key or id') },
      annotations: read,
    },
    run(async ({ issue }: { issue: string }) => {
      const res = await api.get<{ pages: Array<{ id: string; title: string; linkType?: string; space: { key: string } | null; excerpt: string }> }>('/docs/links', { issueId: await resolveIssue(api, issue) });
      return res.pages.map((p) => ({ id: p.id, title: p.title, space: p.space?.key, linkType: p.linkType, excerpt: p.excerpt }));
    })
  );

  tool(
    'docs_page_tree',
    {
      title: 'Doc space page tree',
      description: 'Every page in a space as a tree (id, title, status), to find a page or a parent for docs_move_page.',
      inputSchema: { space: z.string().describe('Space key or id') },
      annotations: read,
    },
    run(async ({ space }: { space: string }) => {
      const pages = await api.get<Array<{ id: string; parentId: string | null; title: string; status: string; locked?: boolean }>>(`/docs/spaces/${encodeURIComponent(space)}/tree`);
      type Node = { id: string; title: string; status: string; locked?: boolean; children?: Node[] };
      const byParent = new Map<string, typeof pages>();
      for (const p of pages) byParent.set(p.parentId ?? '', [...(byParent.get(p.parentId ?? '') ?? []), p]);
      const build = (parent: string, depth: number): Node[] =>
        (byParent.get(parent) ?? []).map((p) => {
          const children = depth < 20 ? build(p.id, depth + 1) : [];
          return { id: p.id, title: p.title, status: p.status, ...(p.locked ? { locked: true } : {}), ...(children.length ? { children } : {}) };
        });
      return { pages: pages.length, tree: build('', 0) };
    })
  );

  tool(
    'docs_page_history',
    {
      title: 'Doc page history',
      description: 'Saved versions of a page (who, when, change note). Pass version to read that version’s text.',
      inputSchema: { pageId: z.string(), version: z.number().int().min(1).optional() },
      annotations: read,
    },
    run(async ({ pageId, version }: { pageId: string; version?: number }) => {
      const id = encodeURIComponent(pageId);
      if (version) {
        const v = await api.get<{ version: number; title: string; content: string; message?: string; author: { name?: string }; createdAt: string }>(`/docs/pages/${id}/versions/${version}`);
        return { version: v.version, title: v.title, message: v.message, author: v.author?.name, at: v.createdAt, text: clip(htmlToText(v.content), 40_000) };
      }
      const list = await api.get<Array<{ version: number; title: string; message?: string; author: { name?: string }; createdAt: string }>>(`/docs/pages/${id}/versions`);
      return list.map((v) => ({ version: v.version, title: v.title, message: v.message, author: v.author?.name, at: v.createdAt }));
    })
  );

  tool(
    'docs_list_comments',
    {
      title: 'Doc page comments',
      description: 'Comments on a page, oldest first, with replies (parentId) and whether each is resolved.',
      inputSchema: { pageId: z.string() },
      annotations: read,
    },
    run(async ({ pageId }: { pageId: string }) => {
      const list = await api.get<Array<{ id: string; parentId: string | null; body: string; resolved?: boolean; author: { name?: string }; mine?: boolean; createdAt: string }>>(
        `/docs/pages/${encodeURIComponent(pageId)}/comments`
      );
      return list.map((c) => ({ id: c.id, parentId: c.parentId, author: c.author?.name, mine: c.mine, resolved: c.resolved, at: c.createdAt, text: clip(htmlToText(c.body), 4000) }));
    })
  );

  tool(
    'list_comments',
    {
      title: 'List issue comments',
      description: 'All comments on an issue, newest first, with ids (to edit or delete your own).',
      inputSchema: { issue: z.string().describe('Issue key or id'), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(100).optional() },
      annotations: read,
    },
    run(async ({ issue, page, limit }: { issue: string; page?: number; limit?: number }) => {
      const res = await api.get<{ data?: Array<{ _id: string; body: string; author?: Ref; createdAt?: string; updatedAt?: string }>; total?: number } | Array<{ _id: string; body: string; author?: Ref; createdAt?: string; updatedAt?: string }>>(
        `/issues/${await resolveIssue(api, issue)}/comments`,
        { page: page ?? 1, limit: limit ?? 50 }
      );
      const list = asList(res);
      return {
        total: Array.isArray(res) ? list.length : (res.total ?? list.length),
        comments: list.map((c) => ({ id: c._id, author: refName(c.author), authorId: refId(c.author), at: c.createdAt, edited: c.updatedAt && c.updatedAt !== c.createdAt ? c.updatedAt : undefined, text: clip(htmlToText(c.body), 4000) })),
      };
    })
  );

  // ── Resources ──────────────────────────────────────────────────────────────

  if (userHasPermission(ctx.user.permissions, TASK_FLOW_PERMISSIONS.TASKFLOW.RESOURCES.ALLOCATION.READ)) tool(
    'my_allocations',
    {
      title: 'My resource allocations',
      description: `The current user's project allocations (needs resource-allocation read access in ${PRODUCT_NAME}).`,
      inputSchema: { status: z.enum(['current', 'upcoming', 'past', 'all']).optional() },
      annotations: read,
    },
    run(async ({ status }: { status?: string }) => api.get('/resources/allocations', { userId: ctx.user.id, status: status ?? 'current' }))
  );

  // ── Record graph ────────────────────────────────────────────────────────────

  tool(
    'find_records',
    {
      title: 'Find records',
      description: `Search one record type (${RECORD_TYPES.join(', ')}) by name, number or key. Returns ids for linked_records and link_records.`,
      inputSchema: { type: recordType, query: z.string().optional().describe('Text to match; omit for the most recent') },
      annotations: read,
    },
    run(async ({ type, query }: { type: RecordType; query?: string }) => api.get('/links/search', { type, q: query ?? '' }))
  );

  tool(
    'linked_records',
    {
      title: 'Linked records',
      description:
        'Everything connected to one record across modules: the deal, quote, contract, project, issues, tickets, invoices, POs, assets and people it links to, ' +
        'whether set on the record itself (source "field") or added as an explicit link (source "link"). Records you cannot access are only counted.',
      inputSchema: { type: recordType, record: recordRef },
      annotations: read,
    },
    run(async ({ type, record }: { type: RecordType; record: string }) => {
      const id = await resolveRecord(api, type, record);
      const graph = await api.get<{ record: RecordSummary; edges: GraphEdge[]; hidden: number }>(`/links/${type}/${id}`);
      return {
        record: graph.record,
        linked: graph.edges.map((e) => ({
          type: e.record.type,
          id: e.record.id,
          title: e.record.title,
          status: e.record.status,
          detail: e.record.subtitle,
          relation: e.relation,
          direction: e.direction,
          source: e.source,
          linkId: e.linkId,
          note: e.note,
        })),
        hiddenFromYou: graph.hidden,
      };
    })
  );

  tool(
    'customer_360',
    {
      title: 'Customer 360',
      description:
        'Everything about one portal customer: health flags (SLA breaches, overdue invoices, outages, overdue issues, renewals), deals, contracts and SLA, ' +
        'projects and open issues, open tickets with SLA state, invoices, payments and monitoring. Sections the user may not see are null.',
      inputSchema: { customer: z.string().describe('Customer id or name') },
      annotations: read,
    },
    run(async ({ customer }: { customer: string }) => api.get(`/customer-360/${await resolveRecord(api, 'customer', customer)}`))
  );

  tool(
    'employee_360',
    {
      title: 'Employee 360',
      description:
        'One person: assigned work, allocations and capacity, timesheet (last 4 weeks), leave, attendance, payslips and skills, with flags ' +
        '(over-allocated, overdue work, unsubmitted timesheet, leave clashing with due work). Use "me" for the current user. Sections the user may not see are null.',
      inputSchema: { person: z.string().describe('"me", an employee id, or a name / employee code') },
      annotations: read,
    },
    run(async ({ person }: { person: string }) => {
      const me = person.trim().toLowerCase() === 'me';
      const data = await api.get(`/employee-360/${me ? 'me' : await resolveRecord(api, 'employee', person)}`);
      if (!data) throw new Error('You have no employee record in this workspace');
      return data;
    })
  );

  // ── Whole API (every module), limited to what this user may call ────────────

  const catalog = () => catalogFor(ctx.user);
  const describe = (e: CatalogEntry) => ({
    method: e.method,
    path: e.path,
    module: e.module,
    needs: e.permissions.map((t) => (t.all?.length ? t.all.join(' + ') : `one of: ${(t.any ?? []).join(', ')}`)).join(' and ') || undefined,
  });

  tool(
    'api_areas',
    {
      title: `${PRODUCT_NAME} API areas`,
      description:
        `Every ${PRODUCT_NAME} area this user can use (CRM, HR, billing, accounts, service desk, assets, procurement, contracts, calendar, monitor, resources, projects, docs…) with how many endpoints each has. Start here for anything the dedicated tools do not cover.`,
      inputSchema: {},
      annotations: read,
    },
    run(async () => {
      const entries = await catalog();
      const areas = new Map<string, { area: string; module?: string; endpoints: number; reads: number; writes: number }>();
      for (const e of entries) {
        const a = areas.get(e.area) ?? { area: e.area, module: e.module, endpoints: 0, reads: 0, writes: 0 };
        a.endpoints++;
        if (e.method === 'GET') a.reads++;
        else a.writes++;
        areas.set(e.area, a);
      }
      return { readOnlyToken: ctx.readOnly, areas: [...areas.values()].sort((x, y) => x.area.localeCompare(y.area)) };
    })
  );

  tool(
    'api_endpoints',
    {
      title: `Find ${PRODUCT_NAME} API endpoints`,
      description: `List endpoints this user can call, by area (e.g. "crm", "hrms", "billing") and/or a word in the path (e.g. "invoice"). Use with api_request. When ${FIELD_LIST_MAX} or fewer match, each shows the body and query fields it declares, with "(required)" on the ones a call must send.`,
      inputSchema: {
        area: z.string().optional().describe('First path segment, from api_areas'),
        search: z.string().optional().describe('Text that must appear in the path; an exact path (e.g. /projects) always shows its fields'),
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
      },
      annotations: read,
    },
    run(async ({ area, search, method }: { area?: string; search?: string; method?: string }) => {
      const q = search?.toLowerCase();
      const list = (await catalog()).filter(
        (e) => (!area || e.area === area.replace(/^\//, '')) && (!q || e.path.toLowerCase().includes(q)) && (!method || e.method === method) && (!ctx.readOnly || e.method === 'GET')
      );
      // Body and query fields for a short list (AUT-285); a long one would run past what one answer can hold.
      const withFields = list.length <= FIELD_LIST_MAX;
      return {
        count: list.length,
        endpoints: list.slice(0, 250).map((e) => ({ ...describe(e), ...(withFields || e.path === search ? describeInputs(e) : {}) })),
        truncated: list.length > 250 || undefined,
        note: withFields ? undefined : `Narrow the list to ${FIELD_LIST_MAX} endpoints or fewer (area, search, method), or search for an exact path, to see the body and query fields each one takes.`,
      };
    })
  );

  tool(
    'api_request',
    {
      title: `Call the ${PRODUCT_NAME} API`,
      description:
        `Call any ${PRODUCT_NAME} endpoint as the current user (find it with api_endpoints). Their permissions and project access are enforced by ${PRODUCT_NAME} on every call. Paths are relative to /api, e.g. GET /crm/deals or PATCH /hrms/employees/<id>. Confirm with the user before changing or deleting data.`,
      inputSchema: {
        method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
        path: z.string().describe('e.g. /crm/deals/66f…; ids from earlier results'),
        query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Query-string parameters'),
        body: z.record(z.unknown()).optional().describe('JSON body for POST / PUT / PATCH'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    run(async ({ method, path, query, body }: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; query?: Record<string, string | number | boolean>; body?: Record<string, unknown> }) => {
      const data = await callAtrium(ctx, method, path, query, body);
      const text = JSON.stringify(data ?? null, null, 1);
      return text.length > 60_000 ? `${text.slice(0, 60_000)}\n… (truncated; use paging or filters for the rest)` : data ?? { ok: true };
    })
  );

  if (ctx.readOnly) return;

  tool(
    'create_project',
    {
      title: 'Create project',
      description: 'Create a project in the active workspace with the default statuses, issue types and priorities (or a project template). The lead defaults to the current user. Ask the user before creating.',
      inputSchema: {
        key: z.string().min(1).max(10).describe('Project key, e.g. APP (issue keys become APP-1, APP-2…)'),
        name: z.string().min(1).max(200),
        description: z.string().max(5000).optional(),
        lead: z.string().optional().describe('User id of the project lead; default is the current user'),
        templateId: z.string().optional().describe('Project template id, to copy its statuses, types and rules'),
      },
      annotations: write,
    },
    run(async (a: { key: string; name: string; description?: string; lead?: string; templateId?: string }) => {
      const p = await api.post<{ _id: string; key: string; name: string; lead?: Ref | string }>('/projects', a);
      return { id: p._id, key: p.key, name: p.name, lead: refId(p.lead) };
    })
  );

  tool(
    'docs_create_space',
    {
      title: 'Create doc space',
      description: 'Create a knowledge space. Linking projects (keys or ids) shares it with their members unless audience says otherwise. You become its admin. Ask the user before creating.',
      inputSchema: {
        key: z.string().min(2).max(10).describe('Short key, letters and digits, starting with a letter, e.g. ENG'),
        name: z.string().min(1).max(80),
        description: z.string().max(2000).optional(),
        projects: z.array(z.string()).max(50).optional().describe('Project keys or ids to link'),
        audience: z.enum(['workspace', 'project', 'restricted']).optional().describe('Who can open it: everyone in the workspace, members of the linked projects, or only its listed members. Default: project when projects are linked, else workspace'),
      },
      annotations: write,
    },
    run(async (a: { key: string; name: string; description?: string; projects?: string[]; audience?: string }) => {
      const space = await api.post<{ id: string; key: string; name: string; audience: string; projects: Array<{ key: string }>; homePageId: string | null }>('/docs/spaces', {
        key: a.key,
        name: a.name,
        description: a.description,
        projectIds: a.projects,
        audience: a.audience,
      });
      return { id: space.id, key: space.key, name: space.name, audience: space.audience, projects: space.projects.map((p) => p.key), homePageId: space.homePageId };
    })
  );

  // ── Writes (hidden for read-only tokens; the API checks permissions again) ──

  tool(
    'bulk_update_issues',
    {
      title: 'Bulk update issues',
      description:
        'Change many issues at once: pick them by `issues` (keys or ids) and/or a `jql` query, then set any of assignee, sprint, status, priority, type, labels or due date. ' +
        'Status, priority and type are matched to each project’s own names; sprint is an id or a sprint name in each issue’s project. ' +
        'Returns per-issue errors and updates the rest. Use dryRun to preview. Ask the user before running it.',
      inputSchema: {
        issues: z.array(z.string()).max(500).optional().describe('Issue keys (APP-12) or ids'),
        jql: z.string().optional().describe('Also select every issue matching this JQL, e.g. `project = APP AND status = Backlog`'),
        max: z.number().int().min(1).max(500).optional().describe('Most issues a JQL selection may touch (default 200)'),
        assignee: z.string().nullable().optional().describe('"me", a user id, or null to unassign'),
        sprint: z.string().nullable().optional().describe('Sprint id or name (in each issue’s project), or null to move to the backlog'),
        status: z.string().optional(),
        priority: z.string().optional(),
        type: z.string().optional(),
        labels: z.array(z.string()).optional().describe('Replaces all labels on each issue'),
        addLabels: z.array(z.string()).optional().describe('Labels to add, keeping the others'),
        removeLabels: z.array(z.string()).optional().describe('Labels to remove, keeping the others'),
        dueDate: z.string().nullable().optional().describe('YYYY-MM-DD or null'),
        dryRun: z.boolean().optional().describe('Resolve and validate only; change nothing'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(async (a: BulkArgs) => bulkUpdateIssues(api, ctx, a))
  );

  tool(
    'create_sprint',
    {
      title: 'Create sprint',
      description:
        `Create a sprint in a project. Sprints live on a Scrum board: by default the project’s first Scrum board, and if the project has none, ${PRODUCT_NAME} creates one with the project’s status columns.`,
      inputSchema: {
        project: z.string().describe('Project id or key'),
        name: z.string().min(1).max(200),
        startDate: z.string().optional().describe('YYYY-MM-DD'),
        endDate: z.string().optional().describe('YYYY-MM-DD'),
        board: z.string().optional().describe('Scrum board id or name (see list_boards); default is the project’s first Scrum board'),
        goal: z.string().max(1000).optional().describe('What the team means to achieve in the sprint'),
      },
      annotations: write,
    },
    run(async (a: { project: string; name: string; startDate?: string; endDate?: string; board?: string; goal?: string }) => {
      const projectId = await resolveProject(api, a.project);
      const sprint = await api.post<{ _id: string; name: string; status?: string; board?: Ref; boardCreated?: boolean }>('/sprints', {
        name: a.name,
        project: projectId,
        board: a.board ? await resolveBoard(api, projectId, a.board) : undefined,
        startDate: a.startDate,
        endDate: a.endDate,
        goal: a.goal,
      });
      return {
        sprint: { id: sprint._id, name: sprint.name, status: sprint.status },
        board: { id: refId(sprint.board), name: refName(sprint.board), created: sprint.boardCreated === true },
      };
    })
  );

  tool(
    'link_records',
    {
      title: 'Link two records',
      description:
        'Add an explicit link between two records of any type (e.g. an issue that delivers a deal, a PO billed to a project). ' +
        'You must be able to open both. Ask the user before linking.',
      inputSchema: {
        from_type: recordType,
        from: recordRef,
        to_type: recordType,
        to: recordRef,
        relation: z.string().max(40).optional().describe('Short label read from → to, e.g. "delivers", "blocks", "billed by" (default "related")'),
        note: z.string().max(500).optional(),
      },
      annotations: write,
    },
    run(async (a: { from_type: RecordType; from: string; to_type: RecordType; to: string; relation?: string; note?: string }) => {
      const [fromId, toId] = await Promise.all([resolveRecord(api, a.from_type, a.from), resolveRecord(api, a.to_type, a.to)]);
      return api.post('/links', { from: { type: a.from_type, id: fromId }, to: { type: a.to_type, id: toId }, relation: a.relation, note: a.note });
    })
  );

  tool(
    'unlink_records',
    {
      title: 'Remove a record link',
      description: 'Remove an explicit link (the linkId from linked_records). Links set on the record itself (source "field") are changed on that record instead. Ask the user first.',
      inputSchema: { link_id: z.string().regex(OBJECT_ID).describe('linkId from linked_records') },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    run(async ({ link_id }: { link_id: string }) => {
      await api.delete(`/links/${link_id}`);
      return { removed: link_id };
    })
  );

  tool(
    'create_issue',
    {
      title: 'Create issue',
      description:
        "Create an issue in a project. Type, priority and status must be names that exist in that project (see get_project). The issue type's default template (list_issue_templates) fills what you leave empty; name another template, or \"none\".",
      inputSchema: {
        project: z.string().describe('Project id or key'),
        title: z.string().min(1).max(300),
        description: z.string().optional().describe('Plain text or Markdown'),
        type: z.string().optional(),
        priority: z.string().optional(),
        status: z.string().optional(),
        assignee: z.string().optional().describe('"me" or a user id'),
        labels: z.array(z.string()).optional(),
        parent: z.string().optional().describe('Parent issue key or id'),
        sprint: z.string().optional().describe('Sprint id'),
        storyPoints: z.number().optional(),
        template: z.string().optional().describe('Issue template name or id, or "none"'),
      },
      annotations: write,
    },
    run(
      async (a: {
        template?: string;
        project: string;
        title: string;
        description?: string;
        type?: string;
        priority?: string;
        status?: string;
        assignee?: string;
        labels?: string[];
        parent?: string;
        sprint?: string;
        storyPoints?: number;
      }) => {
        const created = await api.post<RawIssue>('/issues', {
          project: await resolveProject(api, a.project),
          title: a.title,
          description: a.description,
          type: a.type,
          priority: a.priority,
          status: a.status,
          assignee: a.assignee === 'me' ? ctx.user.id : a.assignee,
          labels: a.labels,
          parent: a.parent ? await resolveIssue(api, a.parent) : undefined,
          sprint: a.sprint,
          storyPoints: a.storyPoints,
          template: a.template,
        });
        // POST /issues answers with bare ids, so read it back for the assignee, sprint and project names.
        // The issue already exists: a failed read must not look like a failed create.
        const full = await api.get<RawIssue>(`/issues/${created._id}`).catch(() => created);
        return { created: issueSummary(full) };
      }
    )
  );

  tool(
    'update_issue',
    {
      title: 'Update issue',
      description:
        'Change fields on an issue (status, assignee, reporter, priority, title, description, labels, parent, dates, estimate, sprint). Only the fields you pass are changed; ' +
        'description replaces the whole text (use edit_issue_description to change part of it), and addLabels/removeLabels keep the other labels.',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        title: z.string().optional(),
        description: z.string().optional(),
        status: z.string().optional(),
        priority: z.string().optional(),
        type: z.string().optional(),
        assignee: z.string().nullable().optional().describe('"me", a user id, or null to unassign'),
        labels: z.array(z.string()).optional().describe('Replaces all labels'),
        addLabels: z.array(z.string()).optional().describe('Labels to add, keeping the others'),
        removeLabels: z.array(z.string()).optional().describe('Labels to remove, keeping the others'),
        parent: z.string().nullable().optional().describe('Parent issue key or id, or null to detach'),
        reporter: z.string().optional().describe('"me" or a user id'),
        dueDate: z.string().nullable().optional().describe('YYYY-MM-DD or null'),
        startDate: z.string().nullable().optional(),
        storyPoints: z.number().nullable().optional(),
        timeEstimateMinutes: z.number().int().nullable().optional(),
        remainingEstimateMinutes: z.number().int().min(0).nullable().optional().describe('Work left in minutes; null to follow the original estimate minus time logged'),
        sprint: z.string().nullable().optional(),
      },
      annotations: write,
    },
    run(
      async ({
        issue,
        assignee,
        reporter,
        parent,
        addLabels,
        removeLabels,
        ...rest
      }: { issue: string; assignee?: string | null; reporter?: string; parent?: string | null; addLabels?: string[]; removeLabels?: string[] } & Record<string, unknown>) => {
      const id = await resolveIssue(api, issue);
      const body: Record<string, unknown> = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
      if (assignee !== undefined) body.assignee = assignee === 'me' ? ctx.user.id : assignee;
      if (reporter !== undefined) body.reporter = reporter === 'me' ? ctx.user.id : reporter;
      if (parent !== undefined) body.parent = parent === null ? null : await resolveIssue(api, parent);
      if (addLabels?.length || removeLabels?.length) {
        const base = (body.labels as string[] | undefined) ?? (await api.get<RawIssue>(`/issues/${id}`)).labels ?? [];
        body.labels = mergeLabels(base, addLabels, removeLabels);
      }
      if (!Object.keys(body).length) throw new Error('Nothing to change');
      const updated = await api.patch<RawIssue>(`/issues/${id}`, body);
      return { updated: issueSummary(updated) };
      }
    )
  );

  tool(
    'add_comment',
    {
      title: 'Comment on issue',
      description: 'Add a comment to an issue as the current user.',
      inputSchema: { issue: z.string().describe('Issue key or id'), body: z.string().min(1).max(20_000) },
      annotations: write,
    },
    run(async ({ issue, body }: { issue: string; body: string }) => {
      await api.post(`/issues/${await resolveIssue(api, issue)}/comments`, { body });
      return { ok: true };
    })
  );

  tool(
    'log_work',
    {
      title: 'Log work',
      description: 'Log time spent on an issue for the current user. By default the time comes off the remaining estimate; set remainingMinutes to a new value or keepRemaining to leave it.',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        minutes: z.number().int().positive().max(24 * 60),
        date: z.string().optional().describe('YYYY-MM-DD, default today'),
        description: z.string().max(2000).optional(),
        remainingMinutes: z.number().int().min(0).optional().describe('Set the remaining time to this; default takes the logged time off it'),
        keepRemaining: z.boolean().optional().describe('Leave the remaining time as it was'),
      },
      annotations: write,
    },
    run(async ({ issue, minutes, date, description, remainingMinutes, keepRemaining }: { issue: string; minutes: number; date?: string; description?: string; remainingMinutes?: number; keepRemaining?: boolean }) => {
      const remaining = remainingMinutes !== undefined ? { mode: 'set', minutes: remainingMinutes } : keepRemaining ? { mode: 'leave' } : undefined;
      await api.post(`/issues/${await resolveIssue(api, issue)}/work-logs`, { minutesSpent: minutes, date: date ?? today(), description, remaining });
      return { ok: true, minutes, date: date ?? today() };
    })
  );

  tool(
    'docs_create_page',
    {
      title: 'Create doc page',
      description: 'Create a page in a space the user can edit. Starts as a draft unless publish is true. Content may be Markdown or HTML, up to 2 million characters.',
      inputSchema: {
        space: z.string().describe('Space key or id'),
        title: z.string().min(1).max(200),
        content: z.string().optional(),
        parentPageId: z.string().optional(),
        issues: z.array(z.string()).optional().describe('Issue keys or ids to link'),
        projects: z.array(z.string()).optional().describe('Project ids or keys to link'),
        labels: z.array(z.string()).optional(),
        publish: z.boolean().optional(),
      },
      annotations: write,
    },
    run(
      async (a: { space: string; title: string; content?: string; parentPageId?: string; issues?: string[]; projects?: string[]; labels?: string[]; publish?: boolean }) => {
        const space = await api.get<{ id: string }>(`/docs/spaces/${encodeURIComponent(a.space)}`);
        const page = await api.post<{ id: string; title: string; status: string; space: { key: string } | null }>('/docs/pages', {
          spaceId: space.id,
          parentId: a.parentPageId ?? null,
          title: a.title,
          content: toHtml(a.content ?? ''),
          issueIds: a.issues ? await Promise.all(a.issues.map((i) => resolveIssue(api, i))) : undefined,
          projectIds: a.projects ? await Promise.all(a.projects.map((p) => resolveProject(api, p))) : undefined,
          labels: a.labels,
          status: a.publish ? 'published' : 'draft',
        });
        return { created: { id: page.id, title: page.title, status: page.status, space: page.space?.key } };
      }
    )
  );

  tool(
    'meeting_notes_propose',
    {
      title: 'Meeting notes to proposals',
      description:
        'Turn meeting notes or a transcript into proposed issues, CRM follow-ups, decisions, risks, a doc page and, for client meetings, a recap. Nothing is created yet. Show the proposals to the user, ask which ones they want, then call meeting_notes_create. Pass about to say which record the meeting was about.',
      inputSchema: {
        notes: z.string().min(20).describe('The notes or transcript, as text'),
        date: z.string().optional().describe('Day of the meeting, YYYY-MM-DD'),
        about: z.object({ type: z.enum(['project', 'issue', 'deal', 'account', 'space']), ref: z.string().describe('Id, issue key, project key, space key, or the exact name of the deal or account') }).optional(),
      },
      annotations: write,
    },
    run(async (a: { notes: string; date?: string; about?: { type: 'project' | 'issue' | 'deal' | 'account' | 'space'; ref: string } }) => {
      const context = a.about && { type: a.about.type, id: a.about.type === 'space' ? a.about.ref : await resolveRecord(api, a.about.type, a.about.ref) };
      return meetingView(await api.post<MeetingData>('/ai/meetings', { notes: a.notes, date: a.date, context }));
    })
  );

  tool(
    'meeting_notes_create',
    {
      title: 'Create from meeting notes',
      description:
        'Create proposals from meeting_notes_propose that the user has confirmed, with their changes. Only pass items the user agreed to. A recap is emailed to the customer, so ask about it separately. Items the user cannot create are refused.',
      inputSchema: {
        meeting: z.string().describe('Id from meeting_notes_propose'),
        items: z
          .array(
            z.object({
              id: z.string(),
              title: z.string().max(200).optional(),
              detail: z.string().optional(),
              personId: z.string().nullable().optional().describe('User id of the owner'),
              dueDate: z.string().nullable().optional().describe('YYYY-MM-DD'),
              projectId: z.string().nullable().optional(),
              sprintId: z.string().nullable().optional(),
              issueType: z.string().nullable().optional(),
              priority: z.string().nullable().optional(),
              recordType: z.enum(['deal', 'account']).nullable().optional(),
              recordId: z.string().nullable().optional(),
              spaceId: z.string().nullable().optional(),
            })
          )
          .min(1),
      },
      annotations: write,
    },
    run(async (a: { meeting: string; items: Array<Record<string, unknown>> }) => meetingView(await api.post<MeetingData>(`/ai/meetings/${encodeURIComponent(a.meeting)}/create`, { items: a.items })))
  );

  tool(
    'docs_update_page',
    {
      title: 'Update doc page',
      description: 'Replace a page’s whole title and/or content (a new version is kept in history), or append to it. A page holds up to 2 million characters. To change only part of a page, use docs_edit_page.',
      inputSchema: {
        pageId: z.string(),
        title: z.string().optional(),
        content: z.string().optional().describe('New full content (Markdown or HTML)'),
        append: z.string().optional().describe('Content to add at the end instead of replacing'),
        changeNote: z.string().optional(),
        publish: z.boolean().optional(),
      },
      annotations: { ...write, destructiveHint: true },
    },
    run(async (a: { pageId: string; title?: string; content?: string; append?: string; changeNote?: string; publish?: boolean }) => {
      const current = await api.get<{ version: number; content: string }>(`/docs/pages/${encodeURIComponent(a.pageId)}`);
      const content = a.content !== undefined ? toHtml(a.content) : a.append !== undefined ? `${current.content}${toHtml(a.append)}` : undefined;
      const page = await api.patch<{ id: string; version: number; status: string }>(`/docs/pages/${encodeURIComponent(a.pageId)}`, {
        title: a.title,
        content,
        baseVersion: current.version,
        message: a.changeNote ?? 'Edited via AI assistant',
        status: a.publish ? 'published' : undefined,
      });
      return { updated: { id: page.id, version: page.version, status: page.status } };
    })
  );

  tool(
    'docs_edit_page',
    {
      title: 'Edit part of a doc page',
      description:
        'Change part of a page without re-sending all of it: exact find-and-replace edits, edits to a section by its heading (replace, append, prepend, insert_before, insert_after, delete, rename), ' +
        'text at the start or end, and the title, labels, linked issues/projects or status. Everything applies in order as one new version, or nothing is saved. ' +
        'Copy find text from docs_get_page (format "html" shows the stored text exactly; headings are in its outline). New content may be Markdown or HTML.',
      inputSchema: {
        pageId: z.string(),
        edits: z
          .array(z.object({ find: z.string().min(1), replace: z.string(), all: z.boolean().optional().describe('Replace every occurrence (otherwise it must occur once)') }))
          .max(50)
          .optional(),
        sections: z
          .array(
            z.object({
              heading: z.string().min(1).describe('Heading text of the section'),
              action: z.enum(['replace', 'append', 'prepend', 'insert_before', 'insert_after', 'delete', 'rename']),
              content: z.string().optional().describe('Markdown or HTML; for rename, the new heading text'),
              occurrence: z.number().int().min(1).optional().describe('Which one when several headings share the text'),
            })
          )
          .max(30)
          .optional(),
        prepend: z.string().optional(),
        append: z.string().optional(),
        title: z.string().min(1).max(200).optional(),
        addLabels: z.array(z.string()).optional(),
        removeLabels: z.array(z.string()).optional(),
        linkIssues: z.array(z.string()).optional().describe('Issue keys or ids to link'),
        unlinkIssues: z.array(z.string()).optional(),
        linkProjects: z.array(z.string()).optional().describe('Project keys or ids to link'),
        unlinkProjects: z.array(z.string()).optional(),
        status: z.enum(['draft', 'published']).optional(),
        changeNote: z.string().max(500).optional(),
      },
      annotations: write,
    },
    run(async (a: DocEditArgs) => docsEditPage(api, a))
  );

  tool(
    'docs_move_page',
    {
      title: 'Move doc page',
      description: 'Move a page (with its children) under another page, to the top of its space, or into another space you can edit.',
      inputSchema: {
        pageId: z.string(),
        parentPageId: z.string().nullable().optional().describe('New parent page id; null for the top level'),
        space: z.string().optional().describe('Space key or id to move into (default: its own space)'),
        index: z.number().int().min(0).optional().describe('Position among the new siblings (default: last)'),
      },
      annotations: write,
    },
    run(async (a: { pageId: string; parentPageId?: string | null; space?: string; index?: number }) => {
      const spaceId = a.space ? (await api.get<{ id: string }>(`/docs/spaces/${encodeURIComponent(a.space)}`)).id : undefined;
      await api.post(`/docs/pages/${encodeURIComponent(a.pageId)}/move`, { parentId: a.parentPageId ?? null, spaceId, index: a.index });
      // The move answers with { moved: true }; read the page back for where it landed.
      const page = await api.get<{ id: string; parentId: string | null; space: { key: string } | null; breadcrumbs: Array<{ title: string }> }>(`/docs/pages/${encodeURIComponent(a.pageId)}`);
      return { moved: { id: page.id, parentId: page.parentId, space: page.space?.key, path: page.breadcrumbs.map((x) => x.title) } };
    })
  );

  tool(
    'docs_delete_page',
    {
      title: 'Move doc page to trash',
      description: 'Move a page and its children to the space trash (restorable with docs_restore_page). Ask the user first.',
      inputSchema: { pageId: z.string() },
      annotations: { ...write, destructiveHint: true },
    },
    run(async ({ pageId }: { pageId: string }) => {
      await api.delete(`/docs/pages/${encodeURIComponent(pageId)}`);
      return { trashed: pageId };
    })
  );

  tool(
    'docs_restore_page',
    {
      title: 'Restore doc page',
      description: 'Bring a page back from the space trash.',
      inputSchema: { pageId: z.string() },
      annotations: write,
    },
    run(async ({ pageId }: { pageId: string }) => {
      const page = await api.post<{ id: string; title: string }>(`/docs/pages/${encodeURIComponent(pageId)}/restore`, {});
      return { restored: { id: page.id, title: page.title } };
    })
  );

  tool(
    'docs_restore_version',
    {
      title: 'Restore doc page version',
      description: 'Make an earlier version (from docs_page_history) the current content; it is saved as a new version. Ask the user first.',
      inputSchema: { pageId: z.string(), version: z.number().int().min(1) },
      annotations: { ...write, destructiveHint: true },
    },
    run(async ({ pageId, version }: { pageId: string; version: number }) => {
      const page = await api.post<{ id: string; version: number }>(`/docs/pages/${encodeURIComponent(pageId)}/versions/${version}/restore`, {});
      return { restored: { id: page.id, fromVersion: version, version: page.version } };
    })
  );

  tool(
    'docs_add_comment',
    {
      title: 'Comment on doc page',
      description: 'Add a comment to a page, or reply to one (parentId from docs_list_comments).',
      inputSchema: { pageId: z.string(), body: z.string().min(1).max(20_000), parentId: z.string().optional() },
      annotations: write,
    },
    run(async ({ pageId, body, parentId }: { pageId: string; body: string; parentId?: string }) => {
      // The API answers with the page's whole comment list; the new one is the latest of the caller's.
      const list = await api.post<Array<{ id: string; mine?: boolean; createdAt: string }>>(`/docs/pages/${encodeURIComponent(pageId)}/comments`, { body: toHtml(body), parentId: parentId ?? null });
      const mine = (Array.isArray(list) ? list : []).filter((c) => c.mine).sort((x, y) => +new Date(y.createdAt) - +new Date(x.createdAt));
      return { created: { id: mine[0]?.id, parentId: parentId ?? null } };
    })
  );

  tool(
    'edit_issue_description',
    {
      title: 'Edit part of an issue description',
      description:
        'Change part of an issue’s description without re-sending it: exact find-and-replace edits, edits to a section by heading (replace, append, prepend, insert_before, insert_after, delete, rename), ' +
        'and text at the start or end. All edits apply or none. Fails rather than overwrite if someone else changed the issue meanwhile. Copy find text from get_issue with format "raw".',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        edits: z.array(z.object({ find: z.string().min(1), replace: z.string(), all: z.boolean().optional() })).max(50).optional(),
        sections: z
          .array(
            z.object({
              heading: z.string().min(1),
              action: z.enum(['replace', 'append', 'prepend', 'insert_before', 'insert_after', 'delete', 'rename']),
              content: z.string().optional(),
              occurrence: z.number().int().min(1).optional(),
            })
          )
          .max(30)
          .optional(),
        prepend: z.string().optional(),
        append: z.string().optional(),
      },
      annotations: write,
    },
    run(async ({ issue, ...plan }: { issue: string } & EditPlan) => {
      const id = await resolveIssue(api, issue);
      const current = await api.get<RawIssue>(`/issues/${id}`);
      const { content, applied } = editOrThrow(current.description ?? '', plan, false);
      const updated = await api.patch<RawIssue>(`/issues/${id}`, { description: content, expectedUpdatedAt: current.updatedAt });
      return { updated: issueSummary(updated), applied };
    })
  );

  tool(
    'link_issues',
    {
      title: 'Link two issues',
      description: 'Add a dependency or relation between two issues (blocks, is_blocked_by, duplicates, is_duplicated_by, relates_to).',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        type: z.enum(['blocks', 'is_blocked_by', 'duplicates', 'is_duplicated_by', 'relates_to']),
        target: z.string().describe('The other issue, key or id'),
      },
      annotations: write,
    },
    run(async ({ issue, type, target }: { issue: string; type: string; target: string }) => {
      const [id, targetId] = await Promise.all([resolveIssue(api, issue), resolveIssue(api, target)]);
      const link = await api.post<{ _id?: string }>(`/issues/${id}/links`, { targetIssueId: targetId, linkType: type });
      return { linked: { linkId: link?._id, issue: issue.toUpperCase(), type, target: target.toUpperCase() } };
    })
  );

  tool(
    'clone_issue',
    {
      title: 'Clone an issue',
      description:
        'Copy an issue in its own project. The copy gets the next key, starts in the project\'s default status and is linked to the original ("clones"). ' +
        'Optionally copies subtasks, checklist, labels, links, attachments and watchers. Ask the user before cloning.',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        title: z.string().max(500).optional().describe('Title for the copy (default: the same title)'),
        subtasks: z.boolean().optional(),
        checklist: z.boolean().optional(),
        labels: z.boolean().optional(),
        links: z.boolean().optional(),
        attachments: z.boolean().optional(),
        watchers: z.boolean().optional(),
      },
      annotations: write,
    },
    run(async (a: { issue: string; title?: string; subtasks?: boolean; checklist?: boolean; labels?: boolean; links?: boolean; attachments?: boolean; watchers?: boolean }) => {
      const id = await resolveIssue(api, a.issue);
      const { issue: _i, ...opts } = a;
      void _i;
      return api.post<{ _id: string; key: string; cloned: number }>(`/issues/${id}/clone`, opts);
    })
  );

  tool(
    'move_issue',
    {
      title: 'Move an issue to another project',
      description:
        'Move an issue and its subtasks to another project. They get new keys there; the old key still finds the issue. ' +
        'Status, type, priority and custom fields go to the target project\'s values with the same name unless mapped; sprint, milestone and versions are cleared. ' +
        'Comments, time, attachments and history stay. Call without confirm first to see the mapping; needs delete here and create there. Ask the user before moving.',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        project: z.string().describe('Target project id or key'),
        statusMap: z.record(z.string(), z.string()).optional().describe('Source status → target status'),
        typeMap: z.record(z.string(), z.string()).optional(),
        priorityMap: z.record(z.string(), z.string()).optional(),
        customFieldMap: z.record(z.string(), z.string()).optional().describe('Source custom field id → target custom field id'),
        confirm: z.boolean().optional().describe('true to move; otherwise only the mapping is returned'),
      },
      annotations: { ...write, destructiveHint: true },
    },
    run(async (a: { issue: string; project: string; statusMap?: Record<string, string>; typeMap?: Record<string, string>; priorityMap?: Record<string, string>; customFieldMap?: Record<string, string>; confirm?: boolean }) => {
      const id = await resolveIssue(api, a.issue);
      const project = await resolveProject(api, a.project);
      if (!a.confirm) return { preview: await api.get(`/issues/${id}/move-preview`, { project }) };
      return api.post(`/issues/${id}/move`, { project, statusMap: a.statusMap, typeMap: a.typeMap, priorityMap: a.priorityMap, customFieldMap: a.customFieldMap });
    })
  );

  tool(
    'unlink_issues',
    {
      title: 'Remove an issue link',
      description: 'Remove a link between issues (linkId from get_issue links). Ask the user first.',
      inputSchema: { issue: z.string().describe('Issue key or id'), linkId: z.string().regex(OBJECT_ID) },
      annotations: { ...write, destructiveHint: true },
    },
    run(async ({ issue, linkId }: { issue: string; linkId: string }) => {
      await api.delete(`/issues/${await resolveIssue(api, issue)}/links/${linkId}`);
      return { removed: linkId };
    })
  );

  tool(
    'update_comment',
    {
      title: 'Edit issue comment',
      description: 'Change the text of a comment on an issue (normally your own; id from list_comments or get_issue).',
      inputSchema: { issue: z.string().describe('Issue key or id'), commentId: z.string().regex(OBJECT_ID), body: z.string().min(1).max(20_000) },
      annotations: write,
    },
    run(async ({ issue, commentId, body }: { issue: string; commentId: string; body: string }) => {
      await api.patch(`/issues/${await resolveIssue(api, issue)}/comments/${commentId}`, { body });
      return { updated: commentId };
    })
  );

  tool(
    'delete_comment',
    {
      title: 'Delete issue comment',
      description: 'Delete a comment on an issue (normally your own). Ask the user first.',
      inputSchema: { issue: z.string().describe('Issue key or id'), commentId: z.string().regex(OBJECT_ID) },
      annotations: { ...write, destructiveHint: true },
    },
    run(async ({ issue, commentId }: { issue: string; commentId: string }) => {
      await api.delete(`/issues/${await resolveIssue(api, issue)}/comments/${commentId}`);
      return { deleted: commentId };
    })
  );

  tool(
    'update_work_log',
    {
      title: 'Edit work log',
      description: 'Change the minutes, date or note of a work log (id from list_work_logs). Time in a submitted or approved timesheet cannot change.',
      inputSchema: {
        issue: z.string().describe('Issue key or id'),
        workLogId: z.string().regex(OBJECT_ID),
        minutes: z.number().int().positive().max(24 * 60).optional(),
        date: z.string().optional().describe('YYYY-MM-DD'),
        description: z.string().max(2000).optional(),
      },
      annotations: write,
    },
    run(async ({ issue, workLogId, minutes, date, description }: { issue: string; workLogId: string; minutes?: number; date?: string; description?: string }) => {
      const body = Object.fromEntries(Object.entries({ minutesSpent: minutes, date, description }).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).length) throw new Error('Nothing to change');
      return api.patch(`/issues/${await resolveIssue(api, issue)}/work-logs/${workLogId}`, body);
    })
  );

  tool(
    'delete_work_log',
    {
      title: 'Delete work log',
      description: 'Delete a work log (id from list_work_logs). Ask the user first.',
      inputSchema: { issue: z.string().describe('Issue key or id'), workLogId: z.string().regex(OBJECT_ID) },
      annotations: { ...write, destructiveHint: true },
    },
    run(async ({ issue, workLogId }: { issue: string; workLogId: string }) => {
      await api.delete(`/issues/${await resolveIssue(api, issue)}/work-logs/${workLogId}`);
      return { deleted: workLogId };
    })
  );

  tool(
    'update_sprint',
    {
      title: 'Update, start or complete a sprint',
      description:
        'Rename a sprint or change its dates (sprint id from list_sprints), and/or start it or complete it. Completing moves its unfinished issues the way the board does. Ask the user before starting or completing.',
      inputSchema: {
        sprint: z.string().regex(OBJECT_ID).describe('Sprint id from list_sprints'),
        name: z.string().min(1).max(200).optional(),
        startDate: z.string().optional().describe('YYYY-MM-DD'),
        endDate: z.string().optional().describe('YYYY-MM-DD'),
        action: z.enum(['start', 'complete']).optional(),
      },
      annotations: write,
    },
    run(async ({ sprint, action, ...fields }: { sprint: string; name?: string; startDate?: string; endDate?: string; action?: 'start' | 'complete' }) => {
      const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (!Object.keys(body).length && !action) throw new Error('Nothing to change');
      let s = Object.keys(body).length ? await api.patch<{ _id: string; name: string; status?: string; startDate?: string; endDate?: string }>(`/sprints/${sprint}`, body) : null;
      if (action) s = await api.post<{ _id: string; name: string; status?: string; startDate?: string; endDate?: string }>(`/sprints/${sprint}/${action}`, {});
      return { sprint: s ? { id: s._id, name: s.name, status: s.status, startDate: s.startDate, endDate: s.endDate } : { id: sprint } };
    })
  );
}

/** Light Markdown → HTML for content written by an assistant; HTML is passed through. */
export function toHtml(input: string): string {
  const text = input.trim();
  if (!text) return '';
  if (/^<([a-z][a-z0-9]*)\b[^>]*>/i.test(text)) return text;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  const out: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && (ordered ? /^\s*\d+\.\s+/ : /^\s*[-*]\s+/).test(lines[i])) {
        items.push(`<li><p>${inline(lines[i].replace(ordered ? /^\s*\d+\.\s+/ : /^\s*[-*]\s+/, ''))}</p></li>`);
        i++;
      }
      i--;
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(`<blockquote><p>${inline(line.replace(/^>\s?/, ''))}</p></blockquote>`);
      continue;
    }
    if (/^---+$/.test(line.trim())) {
      out.push('<hr>');
      continue;
    }
    if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  return out.join('');
}

/** Labels after adding and removing some (case-insensitive), keeping the rest in order. */
export function mergeLabels(base: string[], add: string[] = [], remove: string[] = []): string[] {
  const drop = new Set(remove.map((l) => l.trim().toLowerCase()));
  const out = base.filter((l) => !drop.has(l.toLowerCase()));
  for (const l of add.map((x) => x.trim()).filter(Boolean)) if (!out.some((x) => x.toLowerCase() === l.toLowerCase())) out.push(l);
  return out;
}

// ── Partial content edits ─────────────────────────────────────────────────────

function editOrThrow(source: string, plan: EditPlan, alwaysHtml: boolean) {
  try {
    return applyEdits(source, plan, toHtml, { alwaysHtml });
  } catch (err) {
    if (err instanceof EditError) throw new Error(`Nothing was changed. ${err.message}`);
    throw err;
  }
}

type DocEditArgs = EditPlan & {
  pageId: string;
  title?: string;
  addLabels?: string[];
  removeLabels?: string[];
  linkIssues?: string[];
  unlinkIssues?: string[];
  linkProjects?: string[];
  unlinkProjects?: string[];
  status?: 'draft' | 'published';
  changeNote?: string;
};

type DocPageRaw = {
  id: string;
  title: string;
  content: string;
  version: number;
  status: string;
  labels: string[];
  issues: Array<{ id?: string; _id?: string; key?: string }>;
  projects: Array<{ id: string; key: string }>;
};

/** Read, apply the edits and save against the version read; if someone saved meanwhile, re-apply once to theirs. */
async function docsEditPage(api: AtriumApi, a: DocEditArgs) {
  const path = `/docs/pages/${encodeURIComponent(a.pageId)}`;
  const hasBody = Boolean(a.edits?.length || a.sections?.length || a.prepend?.trim() || a.append?.trim());
  const [linkIssues, unlinkIssues, linkProjects, unlinkProjects] = await Promise.all([
    Promise.all((a.linkIssues ?? []).map((i) => resolveIssue(api, i))),
    Promise.all((a.unlinkIssues ?? []).map((i) => resolveIssue(api, i))),
    Promise.all((a.linkProjects ?? []).map((p) => resolveProject(api, p))),
    Promise.all((a.unlinkProjects ?? []).map((p) => resolveProject(api, p))),
  ]);
  for (let attempt = 0; ; attempt++) {
    const current = await api.get<DocPageRaw>(path);
    const body: Record<string, unknown> = { baseVersion: current.version, message: a.changeNote ?? 'Edited via AI assistant' };
    let applied: string[] = [];
    if (hasBody) {
      const r = editOrThrow(current.content ?? '', { edits: a.edits, sections: a.sections, prepend: a.prepend, append: a.append }, true);
      body.content = r.content;
      applied = r.applied;
    }
    if (a.title !== undefined) body.title = a.title;
    if (a.status) body.status = a.status;
    if (a.addLabels?.length || a.removeLabels?.length) {
      body.labels = mergeLabels(current.labels, a.addLabels, a.removeLabels);
    }
    if (linkIssues.length || unlinkIssues.length) {
      const ids = current.issues.map((i) => String(i.id ?? i._id)).filter((id) => !unlinkIssues.includes(id));
      body.issueIds = [...new Set([...ids, ...linkIssues])];
    }
    if (linkProjects.length || unlinkProjects.length) {
      const ids = current.projects.map((p) => p.id).filter((id) => !unlinkProjects.includes(id));
      body.projectIds = [...new Set([...ids, ...linkProjects])];
    }
    if (Object.keys(body).length === 2) throw new Error('Nothing to change: pass edits, sections, prepend, append, title, labels, links or status');
    try {
      const page = await api.patch<{ id: string; version: number; status: string; title: string; labels: string[] }>(path, body);
      return { updated: { id: page.id, title: page.title, version: page.version, status: page.status, labels: page.labels }, applied };
    } catch (err) {
      if (attempt === 0 && err instanceof AtriumApiError && err.status === 409) continue;
      throw err;
    }
  }
}

// ── Bulk update and sprint helpers ───────────────────────────────────────────

type BulkArgs = {
  issues?: string[];
  jql?: string;
  max?: number;
  assignee?: string | null;
  sprint?: string | null;
  status?: string;
  priority?: string;
  type?: string;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
  dueDate?: string | null;
  dryRun?: boolean;
};
type Named = { id?: string; _id?: string; name: string };
type ProjectConfig = { _id: string; key: string; statuses?: Named[]; priorities?: Named[]; issueTypes?: Named[] };
type SprintRow = { _id: string; name: string; status?: string; project?: Ref };
type Target = { id: string; key?: string; projectId: string; labels: string[] };

const BULK_CHUNK = 100;

/** Every issue matching `jql`, up to `max`. */
async function issuesByJql(api: AtriumApi, jql: string, max: number): Promise<{ issues: RawIssue[]; total: number }> {
  const out: RawIssue[] = [];
  let total = 0;
  for (let page = 1; out.length < max; page += 1) {
    const res = await api.get<Paginated<RawIssue>>('/issues/jql', { jql, page, limit: 100 });
    total = res.total;
    out.push(...res.data);
    if (page >= res.totalPages || !res.data.length) break;
  }
  return { issues: out.slice(0, max), total };
}

/** Exact name match in a project's list, ignoring case; returns the project's own spelling. */
function canonical(list: Named[] | undefined, value: string): string | null {
  if (!list?.length) return value; // project uses defaults — let the API decide
  return list.find((x) => x.name.toLowerCase() === value.trim().toLowerCase())?.name ?? null;
}

export async function bulkUpdateIssues(api: AtriumApi, ctx: McpContext, a: BulkArgs) {
  const fields = ['assignee', 'sprint', 'status', 'priority', 'type', 'labels', 'addLabels', 'removeLabels', 'dueDate'] as const;
  if (!fields.some((f) => a[f] !== undefined)) throw new Error(`Give at least one field to change: ${fields.join(', ')}`);
  if (!a.issues?.length && !a.jql) throw new Error('Select issues with `issues` (keys or ids) and/or `jql`');

  const failed: Array<{ issue: string; error: string }> = [];
  const targets = new Map<string, Target>();
  const add = (i: RawIssue) => {
    const projectId = refId(i.project);
    if (projectId) targets.set(i._id, { id: i._id, key: i.key, projectId, labels: i.labels ?? [] });
  };

  // Keys resolve through JQL in batches; ids through a direct read.
  const refs = [...new Set((a.issues ?? []).map((r) => r.trim()).filter(Boolean))];
  const keys = refs.filter((r) => ISSUE_KEY.test(r)).map((r) => r.toUpperCase());
  const ids = refs.filter((r) => OBJECT_ID.test(r));
  for (const r of refs) if (!ISSUE_KEY.test(r) && !OBJECT_ID.test(r)) failed.push({ issue: r, error: 'Not an issue key or id' });
  for (let i = 0; i < keys.length; i += 50) {
    const batch = keys.slice(i, i + 50);
    const { issues } = await issuesByJql(api, `key in (${batch.join(', ')})`, batch.length);
    issues.forEach(add);
    const found = new Set(issues.map((x) => x.key?.toUpperCase()));
    for (const k of batch) if (!found.has(k)) failed.push({ issue: k, error: 'Not found, or not visible to you' });
  }
  await Promise.all(
    ids.map(async (id) => {
      try {
        add(await api.get<RawIssue>(`/issues/${id}`));
      } catch {
        failed.push({ issue: id, error: 'Not found, or not visible to you' });
      }
    })
  );
  let jqlTotal: number | undefined;
  if (a.jql) {
    const max = a.max ?? 200;
    const res = await issuesByJql(api, a.jql, max);
    res.issues.forEach(add);
    jqlTotal = res.total;
    if (res.total > max) {
      failed.push({ issue: `jql (${res.total - max} more)`, error: `Only the first ${max} matches were selected; raise max or narrow the query` });
    }
  }

  // Per-project names and sprints, so each issue gets values valid in its own project.
  const projectIds = [...new Set([...targets.values()].map((t) => t.projectId))];
  const [configs, sprints] = await Promise.all([
    Promise.all(projectIds.map((id) => api.get<ProjectConfig>(`/projects/${id}`))),
    a.sprint
      ? Promise.all(projectIds.map((id) => api.get<Paginated<SprintRow> | SprintRow[]>('/sprints', { project: id, limit: 100 }).then(asList)))
      : Promise.resolve(projectIds.map(() => [] as SprintRow[])),
  ]);
  const configOf = new Map(projectIds.map((id, i) => [id, configs[i]]));
  const sprintsOf = new Map(projectIds.map((id, i) => [id, sprints[i]]));

  const groups = new Map<string, { updates: Record<string, unknown>; targets: Target[] }>();
  for (const t of targets.values()) {
    const cfg = configOf.get(t.projectId)!;
    const updates: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const [field, list] of [
      ['status', cfg.statuses],
      ['priority', cfg.priorities],
      ['type', cfg.issueTypes],
    ] as const) {
      const value = a[field];
      if (value === undefined) continue;
      const name = canonical(list, value);
      if (name) updates[field] = name;
      else problems.push(`${field} "${value}" does not exist in ${cfg.key} (${(list ?? []).map((x) => x.name).join(', ')})`);
    }
    if (a.sprint !== undefined) {
      if (a.sprint === null) updates.sprint = null;
      else {
        const list = sprintsOf.get(t.projectId) ?? [];
        const hit = OBJECT_ID.test(a.sprint)
          ? list.find((sp) => sp._id === a.sprint)
          : list.find((sp) => sp.name.toLowerCase() === a.sprint!.trim().toLowerCase());
        if (hit) updates.sprint = hit._id;
        else problems.push(`sprint "${a.sprint}" is not a sprint of ${cfg.key}`);
      }
    }
    if (a.assignee !== undefined) updates.assignee = a.assignee === 'me' ? ctx.user.id : a.assignee;
    if (a.labels !== undefined || a.addLabels?.length || a.removeLabels?.length) updates.labels = mergeLabels(a.labels ?? t.labels, a.addLabels, a.removeLabels);
    if (a.dueDate !== undefined) updates.dueDate = a.dueDate;

    if (problems.length) {
      failed.push({ issue: t.key ?? t.id, error: problems.join('; ') });
      continue;
    }
    const sig = JSON.stringify(updates);
    const g = groups.get(sig) ?? { updates, targets: [] };
    g.targets.push(t);
    groups.set(sig, g);
  }

  const planned = [...groups.values()].reduce((n, g) => n + g.targets.length, 0);
  if (a.dryRun) {
    return {
      dryRun: true,
      selected: targets.size,
      wouldUpdate: planned,
      jqlMatches: jqlTotal,
      changes: [...groups.values()].map((g) => ({ updates: g.updates, issues: g.targets.map((t) => t.key ?? t.id) })),
      failed,
    };
  }

  let updated = 0;
  const done: string[] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.targets.length; i += BULK_CHUNK) {
      const chunk = g.targets.slice(i, i + BULK_CHUNK);
      try {
        const res = await api.request<{ updated: number }>('PATCH', '/issues/bulk', { issueIds: chunk.map((t) => t.id), updates: g.updates });
        updated += res?.updated ?? chunk.length;
        done.push(...chunk.map((t) => t.key ?? t.id));
      } catch (err) {
        const why = err instanceof Error ? err.message : 'Update failed';
        for (const t of chunk) failed.push({ issue: t.key ?? t.id, error: why });
      }
    }
  }
  return { selected: targets.size, updated, issues: done, jqlMatches: jqlTotal, failed };
}

/** A board of the project by id or (case-insensitive) name. */
async function resolveBoard(api: AtriumApi, projectId: string, idOrName: string): Promise<string> {
  if (OBJECT_ID.test(idOrName)) return idOrName;
  const boards = asList(await api.get<Paginated<{ _id: string; name: string; type: string }>>('/boards', { project: projectId, limit: 100 }));
  const hit = boards.find((b) => b.name.toLowerCase() === idOrName.trim().toLowerCase());
  if (!hit) throw new Error(`No board "${idOrName}" in this project. Boards: ${boards.map((b) => `${b.name} (${b.type})`).join(', ') || 'none'}`);
  return hit._id;
}
