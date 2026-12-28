/**
 * What "Ask Atrium" can use: the MCP tools, run here as the signed-in person. Reads go through the REST API with
 * their own sign-in, so permissions, record scope and team rules apply as everywhere else. Tools that change
 * something are only noted down, for the person to confirm.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { apiCatalog, matchEntry } from '../../mcp/apiCatalog';
import { AtriumApi, AtriumApiError } from '../../mcp/mcp.api';
import { callAtrium, cleanApiPath, registerTools, type McpContext, type ToolConfig } from '../../mcp/mcp.tools';
import { SENSITIVE_KINDS, closedPath, type Redactor } from '../layer/ai.sensitive';
import type { ToolSpec } from './ask.provider';
import { findRows, queryRows, type RowsQuery } from './ask.rows';
import { PRODUCT_NAME } from '../../../config/brand';

/** Changes it may suggest. */
const PROPOSED = ['create_issue', 'update_issue', 'add_comment', 'log_work'];
/** Left out: api_request is replaced by query_records, which cannot change anything. */
const SKIPPED = ['whoami', 'api_request', 'docs_page_history'];
const MAX_RESULT = 24_000;
const MAX_PAGES = 20;

export type Source = { id: string; label: string; link: string | null; count?: number };
export type Proposal = { tool: string; title: string; input: Record<string, unknown> };
type Handler = (args: unknown) => Promise<CallToolResult>;
type Registered = { config: ToolConfig; handler: Handler };

/**
 * Everything the AI reads passes here: sensitive parts of Atrium are refused and sensitive fields taken out before a
 * tool sees them (AUT-111). Also notices which parts were read and whether the person lacks access to any.
 */
class WatchedApi extends AtriumApi {
  readonly paths = new Set<string>();
  held = false;

  constructor(authorization: string, orgId: string, private readonly redactor: Redactor) {
    super(authorization, orgId);
  }

  override async request<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const closed = closedPath(path);
    if (closed) throw new AtriumApiError(403, `${SENSITIVE_KINDS[closed]}: ${PRODUCT_NAME} never shares this with AI. Tell the user to open the page themselves`);
    this.paths.add(path.split('?')[0]);
    try {
      const data = await super.request<T>(method, path, body);
      const d = data as Record<string, unknown> | null;
      if (/^\/links\//.test(path) && Number(d?.hidden) > 0) this.held = true;
      // Sections the person may not see come back as null.
      if (/^\/(customer|employee)-360\//.test(path) && d && Object.values(d).some((v) => v === null)) this.held = true;
      return this.redactor.strip(data, path.split('?')[0]);
    } catch (err) {
      if (err instanceof AtriumApiError && err.status === 403) this.held = true;
      throw err;
    }
  }
}

export type AskUser = McpContext['user'];
const contextOf = (api: AtriumApi, user: AskUser, orgId: string): McpContext => ({ api, user, workspace: { id: orgId }, readOnly: false });

function registered(ctx: McpContext): Map<string, Registered> {
  const tools = new Map<string, Registered>();
  const collector = { registerTool: (name: string, config: ToolConfig, handler: Handler) => void tools.set(name, { config, handler }) };
  registerTools(collector as unknown as McpServer, ctx);
  return tools;
}

// The generic signature makes the compiler work out every schema in full, as with registerTool.
const toJsonSchema = zodToJsonSchema as unknown as (s: unknown, o: unknown) => Record<string, unknown>;
const jsonSchema = (shape: Record<string, z.ZodTypeAny>) => {
  const { $schema: _drop, ...schema } = toJsonSchema(z.object(shape), { $refStrategy: 'none' });
  return schema;
};

/** Atrium pages that show what an endpoint returns, most specific first. */
const PAGES: Array<[RegExp, string, string]> = [
  [/^\/crm\/deals/, 'Deals', '/crm/deals'],
  [/^\/crm\/leads/, 'Leads', '/crm/leads'],
  [/^\/crm\/accounts/, 'Accounts', '/crm/accounts'],
  [/^\/crm\/contacts/, 'Contacts', '/crm/contacts'],
  [/^\/crm\/quotes/, 'Quotes', '/crm/quotes'],
  [/^\/crm\/contracts/, 'Contracts', '/crm/contracts'],
  [/^\/crm\/activities/, 'Activities', '/crm/activities'],
  [/^\/crm\/campaigns/, 'Campaigns', '/crm/campaigns'],
  [/^\/crm\/commissions/, 'Commissions', '/crm/commissions'],
  [/^\/crm\//, 'CRM dashboard', '/crm'],
  [/^\/billing\/invoices/, 'Invoices', '/billing/invoices'],
  [/^\/billing\/subscriptions/, 'Subscriptions', '/billing/subscriptions'],
  [/^\/billing\//, 'Billing dashboard', '/billing'],
  [/^\/accounts\/expenses/, 'Expenses', '/accounts/expenses'],
  [/^\/accounts\/bills/, 'Bills', '/accounts/bills'],
  [/^\/accounts\//, 'Accounts', '/accounts'],
  [/^\/radar/, 'Risk radar', '/radar'],
  [/^\/insights\//, 'Management insights', '/core/insights'],
  [/^\/hrms\/probation/, 'Probation', '/hrms/probation'],
  [/^\/hrms\/employees/, 'Employees', '/hrms/employees'],
  [/^\/hrms\/leave/, 'Leave', '/hrms/leave'],
  [/^\/hrms\/attendance/, 'Attendance', '/hrms/attendance'],
  [/^\/hrms\/payroll/, 'Payroll', '/hrms/payroll'],
  [/^\/hrms\/training/, 'Training', '/hrms/training'],
  [/^\/hrms\//, 'HRMS dashboard', '/hrms'],
  [/^\/resources\/engagement/, 'Team engagement', '/resources/engagement'],
  [/^\/resources\/utilization/, 'Utilisation', '/resources/utilization'],
  [/^\/resources\/(bench|skills)/, 'Bench and skills', '/resources/bench'],
  [/^\/resources\/allocations/, 'Allocations', '/resources/allocations'],
  [/^\/resources\/forecast/, 'Forecast', '/resources/forecast'],
  [/^\/resources\//, 'Resources', '/resources'],
  [/^\/service\/tickets/, 'Tickets', '/service/tickets'],
  [/^\/service\//, 'Support dashboard', '/service'],
  [/^\/contracts/, 'Contracts', '/contracts'],
  [/^\/assets/, 'Assets', '/assets'],
  [/^\/procurement\/(pos|purchase)/, 'Purchase orders', '/procurement/pos'],
  [/^\/procurement/, 'Procurement', '/procurement'],
  [/^\/calendar/, 'Calendar', '/calendar'],
  [/^\/approvals/, 'Approvals', '/approvals'],
  [/^\/docs/, 'Docs', '/docs'],
  [/^\/me(\/|$)/, 'Me', '/me'],
  [/^\/timesheet/, 'Timesheet', '/timesheet'],
  [/^\/dashboard/, 'Projects dashboard', '/dashboard'],
  [/^\/issues/, 'Issues', '/issues'],
  [/^\/projects$/, 'Projects', '/projects'],
];

function pageOf(path: string): { label: string; link: string | null } {
  const project = /^\/projects\/([a-f0-9]{24})/.exec(path);
  if (project) return { label: 'Project', link: `/projects/${project[1]}` };
  const hit = PAGES.find(([re]) => re.test(path));
  return hit ? { label: hit[1], link: hit[2] } : { label: path, link: null };
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const QUERY_SHAPE = {
  path: z.string().describe('GET endpoint from api_endpoints, e.g. /crm/deals'),
  query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe('Query-string parameters the endpoint takes'),
  rowsAt: z.string().optional().describe('Dotted path of the list inside the answer, when it has more than one'),
  where: z
    .array(z.object({ field: z.string(), op: z.enum(['eq', 'ne', 'in', 'contains', 'gt', 'gte', 'lt', 'lte', 'exists']), value: z.union([scalar, z.array(scalar)]).optional() }))
    .optional()
    .describe('Conditions a row must all meet. Days as YYYY-MM-DD. A field may be dotted: accountId.name'),
  fields: z.array(z.string()).optional().describe('Fields to return for each row. Always include its id (_id, or projectId, employeeId…)'),
  sum: z.array(z.string()).optional().describe('Number fields to add up over every matching row'),
  groupBy: z.string().optional().describe('Count (and sum) the matching rows by this field, e.g. currency or status'),
  sortBy: z.string().optional(),
  descending: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional().describe('Most rows to return (default 50). Counts and sums always cover all matches'),
};
type QueryArgs = RowsQuery & { path: string; query?: Record<string, string | number | boolean> };

type PageShape = { data: unknown[]; total?: number; page?: number; totalPages?: number };

export interface Toolbox {
  specs: ToolSpec[];
  call(name: string, input: unknown): Promise<{ text: string; isError: boolean; step: string }>;
  sources: Map<string, Source>;
  proposals: Proposal[];
  /** Everything the tools returned: a record can only be cited if its id is in here. */
  seen(): string;
  paths: ReadonlySet<string>;
  heldBack(): boolean;
}

export function createToolbox(authorization: string, user: AskUser, orgId: string, redactor: Redactor): Toolbox {
  const api = new WatchedApi(authorization, orgId, redactor);
  const ctx = contextOf(api, user, orgId);
  const tools = registered(ctx);
  const reads = [...tools].filter(([name, t]) => t.config.annotations.readOnlyHint && !SKIPPED.includes(name));
  const writes = PROPOSED.flatMap((name) => (tools.has(name) ? [[name, tools.get(name)!] as const] : []));
  const sources = new Map<string, Source>();
  const proposals: Proposal[] = [];
  const outputs: string[] = [];

  async function queryRecords(a: QueryArgs) {
    const path = cleanApiPath(a.path);
    for (const field of [...(a.where ?? []).map((w) => w.field), ...(a.fields ?? []), ...(a.sum ?? []), a.groupBy, a.sortBy]) {
      const kind = field ? redactor.kindOf(field, path) : null;
      if (kind) throw new Error(`${field} is never shared with AI (${SENSITIVE_KINDS[kind].toLowerCase()}). Leave it out, and tell the user if their question needs it`);
    }
    let data: unknown;
    let incomplete = false;
    try {
      data = await callAtrium(ctx, 'GET', path, a.query);
    } catch (err) {
      // An endpoint that exists but is not in this person's list is something held back, not a typo.
      if (!(err instanceof AtriumApiError) && matchEntry(apiCatalog(), 'GET', path)) api.held = true;
      throw err;
    }
    const first = data as PageShape | null;
    if (first && Array.isArray(first.data) && (first.totalPages ?? 1) > 1 && a.query?.page === undefined) {
      const rows = [...first.data];
      const last = Math.min(first.totalPages!, MAX_PAGES);
      for (let page = 2; page <= last; page++) rows.push(...((await callAtrium(ctx, 'GET', path, { ...a.query, page })) as PageShape).data);
      incomplete = first.totalPages! > last;
      data = { ...first, data: rows };
    }
    const rows = findRows(data, a.rowsAt);
    if (!rows) return { record: data };
    const result = queryRows(rows, a);
    const short = JSON.stringify(result).length <= MAX_RESULT;
    return {
      ...(short ? result : { ...result, rows: undefined, tooLong: 'The rows are too long to show. Ask again with `fields` (and `limit`), using this first row to choose.', firstRow: clip(JSON.stringify(result.rows[0]), 6000) }),
      ...(incomplete ? { incomplete: `Only the first ${rows.length} rows were read, so counts and sums are not the full total. Narrow it with the endpoint's own parameters.` } : {}),
    };
  }

  const specs: ToolSpec[] = [
    {
      name: 'query_records',
      description:
        `Read any ${PRODUCT_NAME} list (or one record) as this user and filter, count, add up and sort it exactly. Use this for every count and total: never add up or count rows yourself. Find endpoints with api_endpoints. Join lists by passing ids from one to \`in\` on another.`,
      schema: jsonSchema(QUERY_SHAPE),
    },
    ...reads.map(([name, t]) => ({ name, description: t.config.description, schema: jsonSchema(t.config.inputSchema) })),
    ...writes.map(([name, t]) => ({
      name,
      description: `${t.config.description} This only suggests the change: the user sees it with a Confirm button, and nothing is changed until they press it. Use it only when they asked for a change.`,
      schema: jsonSchema(t.config.inputSchema),
    })),
  ];

  return {
    specs,
    sources,
    proposals,
    paths: api.paths,
    seen: () => outputs.join('\n'),
    heldBack: () => api.held,
    async call(name, input) {
      const shape = name === 'query_records' ? QUERY_SHAPE : specs.some((s) => s.name === name) ? tools.get(name)!.config.inputSchema : null;
      if (!shape) return { text: `There is no tool called ${name}`, isError: true, step: '' };
      const parsed = z.object(shape as Record<string, z.ZodTypeAny>).safeParse(input ?? undefined);
      if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`, isError: true, step: '' };
      const args = parsed.data as Record<string, unknown>;

      if (PROPOSED.includes(name)) {
        proposals.push({ tool: name, title: tools.get(name)!.config.title, input: args });
        return { text: 'Suggested. The user will see it under your answer and can confirm it. It has not been done.', isError: false, step: `Suggesting: ${tools.get(name)!.config.title}` };
      }
      if (name === 'query_records') {
        const q = args as QueryArgs;
        const page = pageOf(cleanPathOr(q.path));
        try {
          const result = await queryRecords(q);
          return { ...add(page, JSON.stringify(result), 'matched' in result ? result.matched : undefined), step: page.label };
        } catch (err) {
          return { text: err instanceof Error ? err.message : 'Failed', isError: true, step: page.label };
        }
      }
      const tool = tools.get(name)!;
      const before = new Set(api.paths);
      const out = await tool.handler(args);
      const text = out.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      if (out.isError) return { text, isError: true, step: tool.config.title };
      if (/^api_/.test(name)) return { text: clip(text, MAX_RESULT), isError: false, step: '' };
      const path = [...api.paths].filter((p) => !before.has(p)).pop();
      return { ...add({ label: tool.config.title, link: path ? pageOf(path).link : null }, text), step: tool.config.title };
    },
  };

  function add(page: { label: string; link: string | null }, text: string, count?: number) {
    const id = `S${sources.size + 1}`;
    sources.set(id, { id, ...page, count });
    const shown = clip(text, MAX_RESULT);
    outputs.push(shown);
    return { text: `[${id}]\n${shown}`, isError: false };
  }
}

/** Carry out a suggested change, as the person who confirmed it. */
export async function runProposal(authorization: string, user: AskUser, orgId: string, tool: string, input: unknown): Promise<{ ok: boolean; text: string }> {
  const found = PROPOSED.includes(tool) ? registered(contextOf(new AtriumApi(authorization, orgId), user, orgId)).get(tool) : undefined;
  if (!found) return { ok: false, text: 'This change is not available to you' };
  const out = await found.handler(z.object(found.config.inputSchema).parse(input));
  return { ok: !out.isError, text: out.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
}

function cleanPathOr(path: string) {
  try {
    return cleanApiPath(path);
  } catch {
    return path;
  }
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (cut, ${text.length - max} more characters: ask for less)` : text);
