/**
 * MCP endpoint end to end over real HTTP against an in-memory Mongo: the assistant acts as the token's user,
 * sees only that user's projects and issues, and read-only tokens can neither see nor use write tools.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.PA_API_URL = 'off';
process.env.PA_DEFAULT_ORG_ID = '';

import app from '../../app';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { Project } from '../projects/project.model';
import { ProjectMember } from '../projects/projectMember.model';
import { Issue } from '../issues/issue.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { createToken } from '../apiTokens/apiToken.service';
import { toHtml } from './mcp.tools';
import crypto from 'crypto';
import { issueTaskflowAccessTokenForOAuth } from '../auth/auth.service';
import { ApiToken } from '../apiTokens/apiToken.model';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: http.Server;
let base = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};

const MEMBER_PERMS = [
  'issue.issue.read',
  'issue.issue.create',
  'issue.issue.update',
  'issue.comment.create',
  'issue.comment.read',
  'project.project.read',
  // As in the default "Project Member" designation: sprint and board routes check these.
  'sprint.sprint.read',
  'sprint.sprint.update',
  'board.board.read',
  'board.board.update',
];

let rpcId = 0;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { result?: Record<string, unknown>; error?: { message: string }; message?: string } };
}

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const { body } = await rpc(token, 'tools/call', { name, arguments: args });
  const result = body.result as { content: Array<{ text: string }>; isError?: boolean };
  const text = result.content[0]?.text ?? '';
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { isError: Boolean(result.isError), data, text };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_LOOPBACK_URL = `${base}/api`;
  // server/.env (loaded with the app) may point at the real site; discovery URLs must come from the test server here.
  delete process.env.MCP_PUBLIC_URL;

  const [ana, ben, boss] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
    { email: 'boss@example.com', name: 'Boss', role: 'admin', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  await OrganizationMember.create([
    { organization: org._id, user: ana._id, role: 'org_member', status: 'active' },
    { organization: org._id, user: ben._id, role: 'org_member', status: 'active' },
    { organization: org._id, user: boss._id, role: 'org_admin', status: 'active' },
  ]);
  const [app1, secret] = await Project.create([
    { name: 'App', key: 'APP', lead: ana._id, taskflowOrganizationId: org._id, nextIssueNumber: 1 },
    { name: 'Secret', key: 'SEC', lead: ben._id, taskflowOrganizationId: org._id, nextIssueNumber: 1 },
  ]);
  await ProjectMember.create([
    { project: app1._id, user: ana._id, permissions: MEMBER_PERMS },
    { project: secret._id, user: ben._id, permissions: MEMBER_PERMS },
  ]);
  await Issue.create([
    { title: 'Login screen', key: 'APP-1', project: app1._id, reporter: ana._id, assignee: ana._id, status: 'To Do' },
    { title: 'Payroll export', key: 'SEC-1', project: secret._id, reporter: ben._id, status: 'To Do' },
  ]);
  Object.assign(ids, { org: String(org._id), ana: String(ana._id), app: String(app1._id) });
  tokens.ana = (await createToken(String(ana._id), String(org._id), { name: 'claude' })).token;
  tokens.anaRead = (await createToken(String(ana._id), String(org._id), { name: 'claude ro', readOnly: true })).token;
  tokens.boss = (await createToken(String(boss._id), String(org._id), { name: 'claude' })).token;
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('MCP endpoint', () => {
  it('initialises and identifies the token user', async () => {
    const init = await rpc(tokens.ana, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.status).toBe(200);
    expect((init.body.result as { serverInfo: { name: string } }).serverInfo.name).toBe('atrium');
    const me = await call(tokens.ana, 'whoami');
    expect(me.data).toMatchObject({ user: { email: 'ana@example.com' }, workspace: { id: ids.org, name: 'Studio' }, readOnly: false });
  });

  it('rejects requests without an API token', async () => {
    const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const bad = await rpc('atr_not-a-real-token', 'tools/list');
    expect(bad.status).toBe(401);
  });

  it('only shows the user’s own projects and issues', async () => {
    const projects = await call(tokens.ana, 'list_projects');
    expect((projects.data as { projects: Array<{ key: string }> }).projects.map((p) => p.key)).toEqual(['APP']);

    const mine = await call(tokens.ana, 'search_issues', { assignee: 'me' });
    expect((mine.data as { issues: Array<{ key: string }> }).issues.map((i) => i.key)).toEqual(['APP-1']);

    const issue = await call(tokens.ana, 'get_issue', { issue: 'app-1' });
    expect(issue.isError).toBe(false);
    expect(issue.data).toMatchObject({ key: 'APP-1', title: 'Login screen' });

    // Ben's project and issue don't exist as far as Ana's assistant can tell.
    const hidden = await call(tokens.ana, 'get_issue', { issue: 'SEC-1' });
    expect(hidden.isError).toBe(true);
    const searched = await call(tokens.ana, 'search_issues', { text: 'Payroll' });
    expect((searched.data as { issues: unknown[] }).issues).toEqual([]);
    const otherProject = await call(tokens.ana, 'get_project', { project: 'SEC' });
    expect(otherProject.isError).toBe(true);
  });

  it('search_issues text keeps the project and other filters, and finds words in descriptions (AUT-275, AUT-277)', async () => {
    const ana = new mongoose.Types.ObjectId(ids.ana);
    const web = await Project.create({ name: 'Web', key: 'WEB', lead: ana, taskflowOrganizationId: new mongoose.Types.ObjectId(ids.org), nextIssueNumber: 1 });
    await ProjectMember.create({ project: web._id, user: ana, permissions: MEMBER_PERMS });
    await Issue.create([
      { title: 'Full width layout', key: 'APP-90', project: ids.app, reporter: ana, status: 'To Do' },
      { title: 'Tables', key: 'APP-91', project: ids.app, reporter: ana, status: 'Done', description: '<p>Use the full width on wide screens</p>' },
      { title: 'Width of cards', key: 'WEB-1', project: web._id, reporter: ana, status: 'To Do' },
      { title: 'Shared AI layer', key: 'APP-92', project: ids.app, reporter: ana, status: 'To Do', description: 'The Redaction pipeline runs first.' },
    ]);
    const keys = async (args: Record<string, unknown>) => ((await call(tokens.ana, 'search_issues', args)).data as { issues: Array<{ key: string }> }).issues.map((i) => i.key);
    // Without a project, every project Ana can see; with one, only that project.
    expect((await keys({ text: 'width' })).sort()).toEqual(['APP-90', 'APP-91', 'WEB-1']);
    expect((await keys({ project: 'APP', text: 'width' })).sort()).toEqual(['APP-90', 'APP-91']);
    // Title matches come before description-only ones.
    expect(await keys({ project: 'APP', text: 'width' })).toEqual(['APP-90', 'APP-91']);
    // Text combines with the other filters too.
    expect(await keys({ project: 'APP', text: 'width', status: ['To Do'] })).toEqual(['APP-90']);
    // A phrase only in the description is found.
    expect(await keys({ text: 'Redaction pipeline' })).toEqual(['APP-92']);
    // A key still finds its issue.
    expect(await keys({ text: 'WEB-1' })).toEqual(['WEB-1']);
    await Issue.deleteMany({ key: { $in: ['APP-90', 'APP-91', 'APP-92', 'WEB-1'] } });
    await ProjectMember.deleteMany({ project: web._id });
    await Project.deleteOne({ _id: web._id });
  });

  it('create_issue sets and reports the assignee for "me" and for a user id (AUT-3)', async () => {
    for (const assignee of ['me', ids.ana]) {
      const res = await call(tokens.ana, 'create_issue', { project: 'APP', title: `Assigned via ${assignee}`, assignee });
      expect(res.isError).toBe(false);
      const created = (res.data as { created: { id: string; key: string; assignee: string | null } }).created;
      const stored = await Issue.findById(created.id).lean();
      expect(String(stored?.assignee)).toBe(ids.ana);
      expect(created.assignee).toBe('Ana');
      const read = await call(tokens.ana, 'get_issue', { issue: created.key });
      expect(read.data).toMatchObject({ assignee: 'Ana', project: { key: 'APP' } });
    }
    const none = await call(tokens.ana, 'create_issue', { project: 'APP', title: 'Nobody' });
    expect((none.data as { created: { assignee: string | null } }).created.assignee).toBeNull();
  });

  it('writes as the user when the token allows it', async () => {
    const created = await call(tokens.ana, 'create_issue', { project: 'APP', title: 'From Claude' });
    expect(created.isError).toBe(false);
    const key = (created.data as { created: { key: string } }).created.key;
    expect(key).toMatch(/^APP-/);
    const commented = await call(tokens.ana, 'add_comment', { issue: key, body: 'Looks good' });
    expect(commented.isError).toBe(false);
    const issue = await call(tokens.ana, 'get_issue', { issue: key });
    expect((issue.data as { comments: Array<{ text: string }> }).comments.map((c) => c.text)).toContain('Looks good');
  });

  it('shows and edits the record graph within the user’s access', async () => {
    type Linked = { record: { title: string }; linked: Array<{ type: string; title: string; source: string; relation: string; linkId?: string }>; hiddenFromYou: number };
    const before = await call(tokens.ana, 'linked_records', { type: 'issue', record: 'APP-1' });
    expect(before.isError).toBe(false);
    expect((before.data as Linked).linked).toEqual([expect.objectContaining({ type: 'project', title: 'App', source: 'field', relation: 'Project' })]);

    const linked = await call(tokens.ana, 'link_records', { from_type: 'project', from: 'APP', to_type: 'issue', to: 'APP-1', relation: 'delivers' });
    expect(linked.isError).toBe(false);
    const after = (await call(tokens.ana, 'linked_records', { type: 'project', record: 'APP' })).data as Linked;
    const edge = after.linked.find((l) => l.source === 'link');
    expect(edge).toMatchObject({ type: 'issue', title: 'APP-1 · Login screen', relation: 'delivers' });

    // Ben's issue is invisible, so it cannot be linked.
    const hidden = await call(tokens.ana, 'link_records', { from_type: 'project', from: 'APP', to_type: 'issue', to: 'SEC-1' });
    expect(hidden.isError).toBe(true);

    const readOnly = await rpc(tokens.anaRead, 'tools/list');
    const names = (readOnly.body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['linked_records', 'find_records']));
    expect(names).not.toContain('link_records');

    // Customer 360 needs customer-org access, which Ana's role lacks.
    const c360 = await call(tokens.ana, 'customer_360', { customer: 'Acme' });
    expect(c360.isError).toBe(true);

    // Ana has no employee record in this workspace.
    const me360 = await call(tokens.ana, 'employee_360', { person: 'me' });
    expect(me360.isError).toBe(true);
    expect(me360.text).toMatch(/no employee record/i);

    const removed = await call(tokens.ana, 'unlink_records', { link_id: edge!.linkId });
    expect(removed.isError).toBe(false);
    const gone = (await call(tokens.ana, 'linked_records', { type: 'project', record: 'APP' })).data as Linked;
    expect(gone.linked.some((l) => l.source === 'link')).toBe(false);
  });

  it('creates a sprint, adding a Scrum board when the project has none', async () => {
    type Created = { sprint: { id: string; name: string }; board: { id: string; name?: string; created: boolean } };
    const first = await call(tokens.ana, 'create_sprint', { project: 'APP', name: 'Sprint 1' });
    expect(first.isError).toBe(false);
    expect((first.data as Created).board).toMatchObject({ name: 'APP Scrum', created: true });
    const second = await call(tokens.ana, 'create_sprint', { project: 'APP', name: 'Sprint 2' });
    expect((second.data as Created).board).toMatchObject({ id: (first.data as Created).board.id, created: false });
  });

  it('bulk-updates issues by key and JQL with per-issue errors', async () => {
    type Bulk = { selected: number; updated?: number; wouldUpdate?: number; failed: Array<{ issue: string; error: string }>; issues?: string[] };
    await Project.updateOne(
      { key: 'APP' },
      { $set: { statuses: [{ id: 'todo', name: 'To Do', order: 0 }, { id: 'prog', name: 'In Progress', order: 1 }, { id: 'done', name: 'Done', order: 2, isClosed: true }] } }
    );

    const preview = await call(tokens.ana, 'bulk_update_issues', { issues: ['app-1', 'SEC-1', 'nope'], status: 'in progress', dryRun: true });
    expect(preview.isError).toBe(false);
    const p = preview.data as Bulk;
    expect(p).toMatchObject({ selected: 1, wouldUpdate: 1 });
    expect(p.failed.map((f) => f.issue).sort()).toEqual(['SEC-1', 'nope']);
    // Nothing changed on a dry run.
    expect((await call(tokens.ana, 'get_issue', { issue: 'APP-1' })).data).toMatchObject({ status: 'To Do' });

    const bad = await call(tokens.ana, 'bulk_update_issues', { issues: ['APP-1'], status: 'Shipped' });
    expect((bad.data as Bulk).failed[0].error).toMatch(/status "Shipped" does not exist in APP/);

    const res = await call(tokens.ana, 'bulk_update_issues', { jql: 'project = APP', status: 'In Progress', sprint: 'sprint 1', assignee: 'me' });
    expect(res.isError).toBe(false);
    const r = res.data as Bulk;
    expect(r.failed).toEqual([]);
    expect(r.updated).toBe(r.selected);
    expect(r.issues).toContain('APP-1');
    const issue = (await call(tokens.ana, 'get_issue', { issue: 'APP-1' })).data as { status: string; sprint?: string };
    expect(issue.status).toBe('In Progress');
    expect(issue.sprint).toBe('Sprint 1');

    const noSprint = await call(tokens.ana, 'bulk_update_issues', { issues: ['APP-1'], sprint: 'Sprint 9' });
    expect((noSprint.data as Bulk).failed[0].error).toMatch(/not a sprint of APP/);
  });

  it('hides write tools from read-only tokens and the API refuses their writes', async () => {
    const list = await rpc(tokens.anaRead, 'tools/list');
    const names = (list.body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toContain('search_issues');
    expect(names).not.toContain('create_issue');
    expect(names).not.toContain('update_issue');
    expect(names).not.toContain('bulk_update_issues');
    expect(names).not.toContain('create_sprint');

    const write = await call(tokens.anaRead, 'create_issue', { project: 'APP', title: 'Nope' });
    expect(write.isError).toBe(true);

    // The token itself cannot write through the REST API either.
    const direct = await fetch(`${base}/api/issues`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokens.anaRead}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: ids.app, title: 'Nope' }),
    });
    expect(direct.status).toBe(403);
    expect(await Issue.countDocuments({ title: 'Nope' })).toBe(0);
  });
});

describe('whole-API access', () => {
  type Areas = { areas: Array<{ area: string }> };

  it('lists only the areas the user’s permissions open', async () => {
    const ana = (await call(tokens.ana, 'api_areas')).data as Areas;
    const anaAreas = ana.areas.map((a) => a.area);
    expect(anaAreas).toEqual(expect.arrayContaining(['issues', 'projects', 'docs']));
    expect(anaAreas).not.toContain('crm');
    expect(anaAreas).not.toContain('api-tokens');

    const boss = (await call(tokens.boss, 'api_areas')).data as Areas;
    expect(boss.areas.map((a) => a.area)).toEqual(expect.arrayContaining(['crm', 'hrms', 'billing', 'issues']));
  });

  it('calls any permitted endpoint as the user', async () => {
    const issues = await call(tokens.ana, 'api_request', { method: 'GET', path: '/issues', query: { project: ids.app } });
    expect(issues.isError).toBe(false);
    expect((issues.data as { data: Array<{ key: string }> }).data.map((i) => i.key)).toContain('APP-1');

    const deals = await call(tokens.boss, 'api_request', { method: 'GET', path: '/api/crm/deals' });
    expect(deals.isError).toBe(false);
  });

  it('refuses endpoints the user lacks, blocked areas, and writes on read-only tokens', async () => {
    const crm = await call(tokens.ana, 'api_request', { method: 'GET', path: '/crm/deals' });
    expect(crm.isError).toBe(true);
    expect(crm.text).toMatch(/not an endpoint you can use/);

    for (const path of ['/api-tokens', '/auth/login', '/mcp', '/internal/pa/whoami', '/issues/../api-tokens']) {
      const r = await call(tokens.boss, 'api_request', { method: path === '/auth/login' ? 'POST' : 'GET', path });
      expect(r.isError).toBe(true);
    }

    const ro = await call(tokens.anaRead, 'api_request', { method: 'POST', path: '/issues', body: { project: ids.app, title: 'Nope 2' } });
    expect(ro.isError).toBe(true);
    expect(await Issue.countDocuments({ title: 'Nope 2' })).toBe(0);
  });
});

describe('MCP OAuth sign-in', () => {
  const redirect = 'http://localhost:33418/callback';
  const pkce = () => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
  };
  const json = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> });
  const session = (jwt: string) => ({ Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', 'X-Organization-Id': ids.org });

  async function register() {
    const r = await json(
      await fetch(`${base}/api/mcp/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
      })
    );
    expect(r.status).toBe(201);
    return r.body.client_id as string;
  }

  async function authorize(clientId: string, challenge: string, extra: Record<string, unknown> = {}) {
    const jwt = await issueTaskflowAccessTokenForOAuth(ids.ana);
    const params = { client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };
    const r = await json(await fetch(`${base}/api/mcp/oauth/approve`, { method: 'POST', headers: session(jwt), body: JSON.stringify({ ...params, approve: true, ...extra }) }));
    expect(r.status).toBe(200);
    return new URL(r.body.data.redirect as string);
  }

  const exchange = (body: Record<string, string>) =>
    fetch(`${base}/api/mcp/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }).then(json);

  it('advertises how to sign in', async () => {
    const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
    const meta = /resource_metadata="([^"]+)"/.exec(res.headers.get('www-authenticate') ?? '')?.[1];
    expect(meta).toBe(`${base}/api/mcp/.well-known/oauth-protected-resource`);
    const pr = await json(await fetch(meta!));
    expect(pr.body.authorization_servers).toEqual([`${base}/api/mcp`]);
    for (const url of [`${base}/.well-known/oauth-authorization-server/api/mcp`, `${base}/.well-known/oauth-authorization-server`, `${base}/api/mcp/.well-known/openid-configuration`]) {
      const as = await json(await fetch(url));
      expect(as.body).toMatchObject({ issuer: `${base}/api/mcp`, token_endpoint: `${base}/api/mcp/oauth/token`, code_challenge_methods_supported: ['S256'] });
    }
  });

  it('registers, gets consent and issues a token that acts as the user', async () => {
    const clientId = await register();
    const { challenge } = pkce();

    const start = await fetch(
      `${base}/api/mcp/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' })}`,
      { redirect: 'manual' }
    );
    expect(start.status).toBe(302);
    expect(start.headers.get('location')).toMatch(/\/auth\/mcp\?.*client_id=/);

    const back = await authorize(clientId, challenge, { readOnly: true });
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get('state')).toBe('xyz');
    const code = back.searchParams.get('code')!;

    // Wrong PKCE verifier.
    expect((await exchange({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirect, code_verifier: pkce().verifier })).body.error).toBe('invalid_grant');

    const { verifier: v2, challenge: c2 } = pkce();
    const code2 = (await authorize(clientId, c2, { readOnly: true })).searchParams.get('code')!;
    const ok = await exchange({ grant_type: 'authorization_code', code: code2, client_id: clientId, redirect_uri: redirect, code_verifier: v2 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ token_type: 'Bearer' });
    expect(ok.body.access_token).toMatch(/^atr_/);
    // A code works once.
    expect((await exchange({ grant_type: 'authorization_code', code: code2, client_id: clientId, redirect_uri: redirect, code_verifier: v2 })).body.error).toBe('invalid_grant');

    const me = await call(ok.body.access_token, 'whoami');
    expect(me.data).toMatchObject({ user: { email: 'ana@example.com' }, workspace: { id: ids.org }, readOnly: true });
  });

  it('replaces the earlier token when the same client reconnects', async () => {
    const clientId = await register();
    const issue = async () => {
      const { verifier, challenge } = pkce();
      const code = (await authorize(clientId, challenge)).searchParams.get('code')!;
      return (await exchange({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirect, code_verifier: verifier })).body.access_token as string;
    };
    const first = await issue();
    const second = await issue();
    expect((await rpc(first, 'tools/list')).status).toBe(401);
    expect((await rpc(second, 'tools/list')).status).toBe(200);
    expect(await ApiToken.countDocuments({ oauthClientId: clientId, revokedAt: null })).toBe(1);
  });

  it('refuses unknown redirects, plain PKCE and API-token approvals', async () => {
    const clientId = await register();
    const bad = await json(await fetch(`${base}/api/mcp/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: 'https://evil.example/cb', response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`, { redirect: 'manual' }));
    expect(bad.status).toBe(400);
    const plain = await fetch(`${base}/api/mcp/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'plain' })}`, { redirect: 'manual' });
    expect(plain.headers.get('location')).toMatch(/^http:\/\/localhost:33418\/callback\?error=invalid_request/);
    const viaToken = await fetch(`${base}/api/mcp/oauth/approve`, { method: 'POST', headers: session(tokens.ana), body: JSON.stringify({ client_id: clientId, approve: true }) });
    expect(viaToken.status).toBe(403);
    const js = await json(await fetch(`${base}/api/mcp/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['javascript:alert(1)'] }) }));
    expect(js.body.error).toBe('invalid_redirect_uri');
  });
});

describe('partial edits and the tools added with them', () => {
  it('edits part of a doc page, its labels and links, and moves, trashes and restores it', async () => {
    // Boss links APP-1, so Boss must be on APP to see it.
    await ProjectMember.create({ project: ids.app, user: (await User.findOne({ email: 'boss@example.com' }))!._id, permissions: MEMBER_PERMS });
    const space = await call(tokens.boss, 'api_request', { method: 'POST', path: '/docs/spaces', body: { key: 'KB', name: 'Knowledge' } });
    expect(space.isError).toBe(false);
    const created = await call(tokens.boss, 'docs_create_page', { space: 'KB', title: 'Spec', content: '# Spec\n\nIntro.\n\n## Goals\n\nFast login.\n\n## Risks\n\nNone yet.', labels: ['spec'], publish: true });
    const pageId = (created.data as { created: { id: string } }).created.id;

    const read = await call(tokens.boss, 'docs_get_page', { pageId, format: 'html' });
    expect(read.data).toMatchObject({ outline: [{ heading: 'Spec' }, { heading: 'Goals' }, { heading: 'Risks' }], version: 1 });
    expect((read.data as { html: string }).html).toContain('<p>Fast login.</p>');

    const edited = await call(tokens.boss, 'docs_edit_page', {
      pageId,
      edits: [{ find: 'Fast login.', replace: 'Login in under a second.' }],
      sections: [{ heading: 'Risks', action: 'append', content: '- SSO outage' }],
      addLabels: ['auth'],
      removeLabels: ['spec'],
      linkIssues: ['APP-1'],
      changeNote: 'Tighten goals',
    });
    expect(edited.isError).toBe(false);
    expect(edited.data).toMatchObject({ updated: { version: 2, labels: ['auth'] } });
    const after = (await call(tokens.boss, 'docs_get_page', { pageId })).data as { text: string; labels: string[]; linkedIssues: Array<{ key: string }> };
    expect(after.text).toContain('Login in under a second.');
    expect(after.text).toContain('SSO outage');
    expect(after.text).toContain('Intro.');
    expect(after.linkedIssues.map((i) => i.key)).toEqual(['APP-1']);

    // A failed edit saves nothing.
    const bad = await call(tokens.boss, 'docs_edit_page', { pageId, edits: [{ find: 'Intro.', replace: 'x' }, { find: 'not there', replace: 'y' }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/Nothing was changed.*Edit 2/);
    expect(((await call(tokens.boss, 'docs_get_page', { pageId })).data as { version: number }).version).toBe(2);

    const history = (await call(tokens.boss, 'docs_page_history', { pageId })).data as Array<{ version: number; message?: string }>;
    expect(history.map((v) => v.version)).toEqual([2, 1]);
    expect(history[0].message).toBe('Tighten goals');
    expect(((await call(tokens.boss, 'docs_page_history', { pageId, version: 1 })).data as { text: string }).text).toContain('Fast login.');
    expect((await call(tokens.boss, 'docs_restore_version', { pageId, version: 1 })).data).toMatchObject({ restored: { version: 3 } });

    const child = (await call(tokens.boss, 'docs_create_page', { space: 'KB', title: 'Notes' })).data as { created: { id: string } };
    expect((await call(tokens.boss, 'docs_move_page', { pageId: child.created.id, parentPageId: pageId })).data).toMatchObject({ moved: { parentId: pageId } });
    const tree = (await call(tokens.boss, 'docs_page_tree', { space: 'KB' })).data as { tree: Array<{ id: string; children?: Array<{ id: string }> }> };
    expect(tree.tree.find((n) => n.id === pageId)?.children?.map((c) => c.id)).toEqual([child.created.id]);

    const comment = await call(tokens.boss, 'docs_add_comment', { pageId, body: 'Looks **good**' });
    expect(comment.isError).toBe(false);
    expect((await call(tokens.boss, 'docs_list_comments', { pageId })).data).toMatchObject([{ text: 'Looks good' }]);

    expect((await call(tokens.boss, 'docs_delete_page', { pageId: child.created.id })).isError).toBe(false);
    expect((await call(tokens.boss, 'docs_get_page', { pageId: child.created.id })).isError).toBe(true);
    expect((await call(tokens.boss, 'docs_restore_page', { pageId: child.created.id })).data).toMatchObject({ restored: { title: 'Notes' } });
  });

  it('edits part of an issue description, labels, links and comments', async () => {
    await Issue.updateOne({ key: 'APP-1' }, { $set: { description: '## Steps\n\nOpen login.\n\n## Expected\n\nIt works.', labels: ['ui'] } });
    const edited = await call(tokens.ana, 'edit_issue_description', {
      issue: 'APP-1',
      sections: [{ heading: 'Expected', action: 'replace', content: 'Signed in within 1s.' }],
      append: '## Notes\n\nSeen on Safari.',
    });
    expect(edited.isError).toBe(false);
    expect((await Issue.findOne({ key: 'APP-1' }).lean())!.description).toBe('## Steps\n\nOpen login.\n\n## Expected\n\nSigned in within 1s.\n\n## Notes\n\nSeen on Safari.');
    const raw = (await call(tokens.ana, 'get_issue', { issue: 'APP-1', format: 'raw' })).data as { description: string; descriptionFormat: string; descriptionOutline: Array<{ heading: string }> };
    expect(raw.descriptionFormat).toBe('markdown');
    expect(raw.descriptionOutline.map((h) => h.heading)).toEqual(['Steps', 'Expected', 'Notes']);
    const missing = await call(tokens.ana, 'edit_issue_description', { issue: 'APP-1', edits: [{ find: 'nope', replace: 'x' }] });
    expect(missing.isError).toBe(true);

    expect((await call(tokens.ana, 'update_issue', { issue: 'APP-1', addLabels: ['login', 'UI'], removeLabels: [] })).isError).toBe(false);
    expect((await Issue.findOne({ key: 'APP-1' }).lean())!.labels).toEqual(['ui', 'login']);
    await call(tokens.ana, 'update_issue', { issue: 'APP-1', removeLabels: ['UI'] });
    expect((await Issue.findOne({ key: 'APP-1' }).lean())!.labels).toEqual(['login']);

    const other = (await call(tokens.ana, 'create_issue', { project: 'APP', title: 'Session expiry' })).data as { created: { key: string } };
    const linked = await call(tokens.ana, 'link_issues', { issue: 'APP-1', type: 'blocks', target: other.created.key });
    expect(linked.isError).toBe(false);
    const links = ((await call(tokens.ana, 'get_issue', { issue: 'APP-1' })).data as { links: Array<{ linkId: string; type: string; key: string }> }).links;
    expect(links).toMatchObject([{ type: 'blocks', key: other.created.key }]);
    // The other issue reads the same link the other way round (AUT-290).
    const back = ((await call(tokens.ana, 'get_issue', { issue: other.created.key })).data as { links: Array<{ type: string; direction: string; key: string }> }).links;
    expect(back).toMatchObject([{ type: 'is_blocked_by', direction: 'inbound', key: 'APP-1' }]);
    expect((await call(tokens.ana, 'unlink_issues', { issue: 'APP-1', linkId: links[0].linkId })).isError).toBe(false);
    expect(((await call(tokens.ana, 'get_issue', { issue: 'APP-1' })).data as { links: unknown[] }).links).toHaveLength(0);

    await call(tokens.ana, 'add_comment', { issue: 'APP-1', body: 'First try' });
    const comments = (await call(tokens.ana, 'list_comments', { issue: 'APP-1' })).data as { comments: Array<{ id: string; text: string }> };
    expect(comments.comments[0].text).toBe('First try');
    expect((await call(tokens.ana, 'update_comment', { issue: 'APP-1', commentId: comments.comments[0].id, body: 'Second try' })).isError).toBe(false);
    expect(((await call(tokens.ana, 'list_comments', { issue: 'APP-1' })).data as { comments: Array<{ text: string }> }).comments[0].text).toBe('Second try');
    // Deleting comments needs the delete permission, which this member lacks.
    expect((await call(tokens.ana, 'delete_comment', { issue: 'APP-1', commentId: comments.comments[0].id })).isError).toBe(true);
  });

  it('bulk-adds labels while keeping each issue’s own', async () => {
    await Issue.updateOne({ key: 'APP-1' }, { $set: { labels: ['a'] } });
    const res = await call(tokens.ana, 'bulk_update_issues', { issues: ['APP-1'], addLabels: ['b'] });
    expect(res.isError).toBe(false);
    expect((await Issue.findOne({ key: 'APP-1' }).lean())!.labels).toEqual(['a', 'b']);
  });

  it('renames, starts and completes a sprint', async () => {
    const made = (await call(tokens.ana, 'create_sprint', { project: 'APP', name: 'Sprint X' })).data as { sprint: { id: string } };
    const renamed = await call(tokens.ana, 'update_sprint', { sprint: made.sprint.id, name: 'Sprint Y', endDate: '2027-01-15' });
    expect(renamed.data).toMatchObject({ sprint: { name: 'Sprint Y' } });
    const started = await call(tokens.ana, 'update_sprint', { sprint: made.sprint.id, action: 'start' });
    expect(started.text).toMatch(/active/);
    const done = await call(tokens.ana, 'update_sprint', { sprint: made.sprint.id, action: 'complete' });
    expect(done.text).toMatch(/completed/);
    expect((await call(tokens.ana, 'update_sprint', { sprint: made.sprint.id })).text).toMatch(/Nothing to change/);
  });

  it('hides the new write tools from read-only tokens', async () => {
    const { body } = await rpc(tokens.anaRead, 'tools/list');
    const names = ((body.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    for (const w of ['docs_edit_page', 'edit_issue_description', 'link_issues', 'update_comment', 'update_sprint', 'docs_move_page']) expect(names).not.toContain(w);
    for (const r of ['docs_page_tree', 'docs_page_history', 'docs_list_comments', 'list_comments']) expect(names).toContain(r);
  });
});

describe('toHtml', () => {
  it('turns simple Markdown into editor HTML and passes HTML through', () => {
    expect(toHtml('# Title\n\n- a\n- **b**\n\n`x`')).toBe('<h1>Title</h1><ul><li><p>a</p></li><li><p><strong>b</strong></p></li></ul><p><code>x</code></p>');
    expect(toHtml('<p>keep</p>')).toBe('<p>keep</p>');
  });
});

describe('creating projects and doc spaces (AUT-285)', () => {
  type Endpoints = { endpoints: Array<{ method: string; path: string; body?: Record<string, string> }> };

  it('shows the body fields an endpoint takes, and creates a project and a space linked to it by key', async () => {
    const projects = (await call(tokens.boss, 'api_endpoints', { area: 'projects', method: 'POST', search: '/projects' })).data as Endpoints;
    const createProject = projects.endpoints.find((e) => e.path === '/projects');
    expect(createProject?.body).toEqual(expect.objectContaining({ name: 'string (required)', key: 'string (required)', lead: 'string' }));

    const spaces = (await call(tokens.boss, 'api_endpoints', { area: 'docs', method: 'POST', search: 'spaces' })).data as Endpoints;
    const createSpace = spaces.endpoints.find((e) => e.path === '/docs/spaces');
    expect(createSpace?.body).toEqual(expect.objectContaining({ key: 'string (required)', name: 'string (required)', projectIds: expect.stringMatching(/^list of string or/) }));

    const bossId = String((await User.findOne({ email: 'boss@example.com' }))!._id);
    const made = await call(tokens.boss, 'create_project', { key: 'KAN', name: 'Kaniyan' });
    expect(made.isError).toBe(false);
    expect(made.data).toMatchObject({ key: 'KAN', name: 'Kaniyan', lead: bossId });

    const space = await call(tokens.boss, 'docs_create_space', { key: 'RTIDOC', name: 'RTI docs', projects: ['kan'] });
    expect(space.isError).toBe(false);
    expect(space.data).toMatchObject({ key: 'RTIDOC', audience: 'project', projects: ['KAN'] });

    // The old silent drop: a field the space doesn't take is now refused by name.
    const typo = await call(tokens.boss, 'api_request', { method: 'POST', path: '/docs/spaces', body: { key: 'TYPO', name: 'Typo', projectKeys: ['KAN'] } });
    expect(typo.isError).toBe(true);
    expect(typo.text).toMatch(/Unknown field: projectKeys/);

    const found = (await call(tokens.boss, 'list_projects', { search: 'kan' })).data as { projects: Array<{ key: string }> };
    expect(found.projects.map((p) => p.key)).toEqual(['KAN']);
  });

  it('keeps the new write tools from read-only tokens', async () => {
    const names = ((await rpc(tokens.anaRead, 'tools/list')).body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toContain('list_projects');
    expect(names).not.toContain('create_project');
    expect(names).not.toContain('docs_create_space');
  });
});
