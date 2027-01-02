import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { requireTaskflowUser } from '../../middleware/requireTaskflowUser';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './monitor.controller';
import { createIssueFromErrorGroup } from './errorIssue.service';
import { getOnCall, setOnCall } from './onCall.service';
import { z } from 'zod';
import { describeBody, validate } from '../../middleware/validate';
import * as heartbeats from './heartbeat.service';
import * as metrics from './metrics.service';
import * as tracing from './tracing.service';
import * as deploys from './deploys.service';
import * as rum from './rum.service';
import * as rootCause from './rootCause.service';
import * as slo from './slo.service';
import * as maintenance from './maintenance.service';
import * as security from './security.service';
import { mobileHealth } from './mobile.service';
import { aiActor, rateLimit as aiRateLimit } from '../ai/ai.guards';
import { assertProjectInWorkspace } from './setup.service';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import { getWhatsappAlertSettings, testWhatsappAlerts, updateWhatsappAlertSettings, WHATSAPP_TRIGGERS } from './whatsappAlerts.service';

const M = TASK_FLOW_PERMISSIONS.TASKFLOW.MONITOR;
const read = [M.PROJECT.READ, M.LOG.READ, M.ERROR.READ];
const manageEnv = [M.ENVIRONMENT.MANAGE];
const manageApp = [M.APP.MANAGE];
const manageProject = [M.PROJECT.MANAGE];
const manageUptime = [M.UPTIME.MANAGE];
const readAlert = [M.ALERT.READ, ...read];
const manageAlert = [M.ALERT.MANAGE];

const staff = Router();
staff.use(authMiddleware);
staff.use(requireTaskflowUser);
staff.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

staff.get('/projects', requireAnyPermission(read), asyncHandler(ctrl.listProjects));
staff.get('/pm-suggestions', requireAnyPermission(read), asyncHandler(ctrl.listPmSuggestions));
staff.post('/projects', requireAnyPermission(manageProject), asyncHandler(ctrl.createProject));
staff.get('/projects/:projectId', requireAnyPermission(read), asyncHandler(ctrl.getProject));
staff.get(
  '/projects/:projectId/on-call',
  requireAnyPermission(read),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & { activeOrganizationId?: string };
    res.json({ success: true, data: await getOnCall(r.activeOrganizationId, req.params.projectId) });
  })
);
staff.put(
  '/projects/:projectId/on-call',
  requireAnyPermission(manageAlert),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & { activeOrganizationId?: string };
    res.json({ success: true, data: await setOnCall(r.activeOrganizationId, req.params.projectId, req.body ?? {}) });
  })
);
// WhatsApp alert settings (AUT-421): the same routes serve the Monitor UI and the MCP tools, with the same checks.
const whatsappTrigger = z.enum(WHATSAPP_TRIGGERS as [string, ...string[]]);
const whatsappSettingsBody = z.object({
  enabled: z.boolean().optional().describe('Send Monitor alerts to WhatsApp for this project'),
  recipients: z
    .array(
      z.object({
        label: z.string().max(80).optional().describe('Who or what this chat is, e.g. "Ops group"'),
        number: z.string().optional().describe('Phone number with country code, e.g. +91 98765 43210'),
        chatId: z.string().optional().describe('Or a WhatsApp chat id: …@c.us, a group …@g.us, or …@lid'),
        triggers: z.array(whatsappTrigger).optional().describe('Triggers this chat gets; empty uses defaultTriggers'),
        enabled: z.boolean().optional(),
      })
    )
    .max(20)
    .optional()
    .describe('Replaces the whole list of WhatsApp recipients'),
  defaultTriggers: z.array(whatsappTrigger).optional().describe('Triggers for recipients that do not choose their own'),
  editors: z
    .enum(['alert_managers', 'project_managers', 'listed_users'])
    .optional()
    .describe('Who may change these settings; only Monitor project managers can change this'),
  editorUserIds: z.array(z.string()).optional().describe('With editors=listed_users: the workspace members who may edit'),
  maxPerHourPerRecipient: z.number().int().min(1).max(200).optional().describe('Messages per chat per hour (default 10)'),
  maxPerHourProject: z.number().int().min(1).max(1000).optional().describe('Messages for the whole project per hour (default 30)'),
  reportHeldBack: z.boolean().optional().describe('Say in the next message how many alerts the hourly cap held back'),
});
type AuthedReq = { user?: { id: string; permissions?: string[] }; activeOrganizationId?: string };
const heartbeatBody = z.object({
  name: z.string().describe('What the job is, e.g. "Nightly backup"'),
  schedule: z
    .object({
      type: z.enum(['interval', 'cron']),
      intervalMinutes: z.number().int().optional().describe('With type=interval: minutes between runs'),
      cron: z.string().optional().describe('With type=cron: 5-part schedule, e.g. "0 2 * * *"'),
      timezone: z.string().optional().describe('With type=cron: IANA time zone, e.g. Asia/Kolkata (default UTC)'),
    })
    .describe('When the job is expected to run'),
  graceMinutes: z.number().int().min(0).max(1440).optional().describe('How late a ping may be before it alerts (default 5)'),
  enabled: z.boolean().optional(),
  environmentId: z.string().optional(),
  appId: z.string().optional(),
});
staff.get(
  '/projects/:projectId/whatsapp-alerts',
  requireAnyPermission(readAlert),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    res.json({ success: true, data: await getWhatsappAlertSettings(r.activeOrganizationId, req.params.projectId, r.user) });
  })
);
staff.put(
  '/projects/:projectId/whatsapp-alerts',
  requireAnyPermission(manageAlert),
  validate(whatsappSettingsBody),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    const data = await updateWhatsappAlertSettings(r.activeOrganizationId, req.params.projectId, req.body ?? {}, r.user!);
    res.json({ success: true, data });
  })
);
staff.post(
  '/projects/:projectId/whatsapp-alerts/test',
  requireAnyPermission(manageAlert),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    res.json({ success: true, data: await testWhatsappAlerts(r.activeOrganizationId, req.params.projectId, r.user!) });
  })
);
staff.delete('/projects/:projectId', requireAnyPermission(manageProject), asyncHandler(ctrl.deleteProject));

staff.get('/projects/:projectId/overview', requireAnyPermission(read), asyncHandler(ctrl.overview));
staff.get('/projects/:projectId/environments', requireAnyPermission(read), asyncHandler(ctrl.listEnvironments));
staff.post('/projects/:projectId/environments', requireAnyPermission(manageEnv), asyncHandler(ctrl.createEnvironment));
staff.delete('/projects/:projectId/environments/:id', requireAnyPermission(manageEnv), asyncHandler(ctrl.deleteEnvironment));

staff.get('/projects/:projectId/apps', requireAnyPermission(read), asyncHandler(ctrl.listApps));
staff.post('/projects/:projectId/apps', requireAnyPermission(manageApp), asyncHandler(ctrl.createApp));
staff.post('/projects/:projectId/apps/:appId/rotate-key', requireAnyPermission(manageApp), asyncHandler(ctrl.rotateKey));
staff.delete('/projects/:projectId/apps/:appId', requireAnyPermission(manageApp), asyncHandler(ctrl.deleteApp));

staff.get('/projects/:projectId/logs', requireAnyPermission([M.LOG.READ, ...read]), asyncHandler(ctrl.logs));
staff.get('/projects/:projectId/errors', requireAnyPermission([M.ERROR.READ, ...read]), asyncHandler(ctrl.errors));
staff.get('/projects/:projectId/errors/:groupId', requireAnyPermission([M.ERROR.READ, ...read]), asyncHandler(ctrl.errorGroup));
staff.patch('/projects/:projectId/errors/:groupId', requireAnyPermission([M.ERROR.UPDATE]), asyncHandler(ctrl.patchErrorGroup));
staff.post(
  '/projects/:projectId/errors/:groupId/issue',
  requireAnyPermission([M.ERROR.UPDATE]),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & { user?: { id: string; permissions?: string[] }; activeOrganizationId?: string };
    const data = await createIssueFromErrorGroup({
      workspaceId: r.activeOrganizationId,
      monitorProjectId: req.params.projectId,
      groupId: req.params.groupId,
      pmProjectId: String(req.body?.pmProjectId ?? ''),
      user: { id: r.user!.id, permissions: r.user!.permissions },
    });
    res.status(201).json({ success: true, data });
  })
);
staff.get('/projects/:projectId/live-users', requireAnyPermission([M.LIVE.READ, ...read]), asyncHandler(ctrl.liveUsers));
staff.get('/projects/:projectId/transactions', requireAnyPermission([M.PERF.READ, ...read]), asyncHandler(ctrl.transactions));
staff.get('/projects/:projectId/http', requireAnyPermission([M.HTTP.READ, ...read]), asyncHandler(ctrl.httpCalls));
staff.get('/projects/:projectId/vitals', requireAnyPermission([M.VITALS.READ, ...read]), asyncHandler(ctrl.vitals));
staff.get('/projects/:projectId/events', requireAnyPermission([M.EVENT.READ, ...read]), asyncHandler(ctrl.events));
staff.get('/projects/:projectId/releases', requireAnyPermission([M.RELEASE.READ, ...read]), asyncHandler(ctrl.releases));
staff.get('/projects/:projectId/devices', requireAnyPermission([M.LIVE.READ, ...read]), asyncHandler(ctrl.devices));
staff.get('/projects/:projectId/uptime', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(ctrl.uptimeChecks));
staff.post('/projects/:projectId/uptime', requireAnyPermission(manageUptime), asyncHandler(ctrl.createUptime));
staff.patch('/projects/:projectId/uptime/:checkId', requireAnyPermission(manageUptime), asyncHandler(ctrl.updateUptime));
staff.delete('/projects/:projectId/uptime/:checkId', requireAnyPermission(manageUptime), asyncHandler(ctrl.deleteUptime));
staff.get('/projects/:projectId/uptime-samples', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(ctrl.uptimeSamples));

staff.get('/projects/:projectId/alerts', requireAnyPermission(readAlert), asyncHandler(ctrl.listAlerts));
staff.post('/projects/:projectId/alerts', requireAnyPermission(manageAlert), asyncHandler(ctrl.createAlert));
staff.patch('/projects/:projectId/alerts/:alertId', requireAnyPermission(manageAlert), asyncHandler(ctrl.updateAlert));
staff.delete('/projects/:projectId/alerts/:alertId', requireAnyPermission(manageAlert), asyncHandler(ctrl.deleteAlert));
staff.post('/projects/:projectId/alerts/:alertId/test', requireAnyPermission(manageAlert), asyncHandler(ctrl.testAlert));
staff.get('/projects/:projectId/alert-deliveries', requireAnyPermission(readAlert), asyncHandler(ctrl.alertDeliveries));

// Heartbeats (AUT-423): staff manage them; jobs ping a secret URL with no sign-in.
staff.get('/projects/:projectId/heartbeats', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await heartbeats.listHeartbeats(r.activeOrganizationId, req.params.projectId) });
}));
staff.post('/projects/:projectId/heartbeats', requireAnyPermission(manageUptime), describeBody(heartbeatBody), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.status(201).json({ success: true, data: await heartbeats.createHeartbeat(r.activeOrganizationId, req.params.projectId, req.body ?? {}) });
}));
staff.patch('/projects/:projectId/heartbeats/:heartbeatId', requireAnyPermission(manageUptime), describeBody(heartbeatBody.partial().extend({ rotateToken: z.boolean().optional().describe('Give the heartbeat a new ping URL') })), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await heartbeats.updateHeartbeat(r.activeOrganizationId, req.params.projectId, req.params.heartbeatId, req.body ?? {}) });
}));
staff.delete('/projects/:projectId/heartbeats/:heartbeatId', requireAnyPermission(manageUptime), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await heartbeats.deleteHeartbeat(r.activeOrganizationId, req.params.projectId, req.params.heartbeatId) });
}));
staff.get('/projects/:projectId/heartbeats/:heartbeatId/pings', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await heartbeats.listHeartbeatPings(r.activeOrganizationId, req.params.projectId, req.params.heartbeatId) });
}));

// Tracing (AUT-425): one transaction's spans, and p50/p95 per endpoint.
staff.get('/projects/:projectId/transactions-summary', requireAnyPermission([M.PERF.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  const qs = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await tracing.endpointSummary(r.activeOrganizationId, req.params.projectId, { from: qs.from, to: qs.to, appId: qs.appId, environmentId: qs.environmentId }) });
}));
staff.get('/projects/:projectId/transactions/:transactionId', requireAnyPermission([M.PERF.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await tracing.getTransaction(r.activeOrganizationId, req.params.projectId, req.params.transactionId) });
}));

// AI root-cause summary (AUT-430), with the workspace's AI provider; not offered when none is set up.
staff.get('/projects/:projectId/ai-summary-available', requireAnyPermission([M.ERROR.READ, ...read]), asyncHandler(async (req, res) => {
  res.json({ success: true, data: { available: await rootCause.rootCauseAvailable(aiActor(req)) } });
}));
staff.post('/projects/:projectId/errors/:groupId/summarize', requireAnyPermission([M.ERROR.UPDATE]), aiRateLimit, asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  await assertProjectInWorkspace(req.params.projectId, requireWorkspaceId(r.activeOrganizationId));
  res.json({ success: true, data: await rootCause.summarizeErrorGroup(r.activeOrganizationId, req.params.projectId, req.params.groupId, aiActor(req)) });
}));
staff.post('/projects/:projectId/errors/:groupId/summary-to-ticket', requireAnyPermission([M.ERROR.UPDATE]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await rootCause.summaryToTicket(r.activeOrganizationId, req.params.projectId, req.params.groupId, r.user!) });
}));

// Real user monitoring (AUT-429): pages by p75 load time and vitals.
staff.get('/projects/:projectId/pages', requireAnyPermission([M.VITALS.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  const qs = req.query as Record<string, string | undefined>;
  res.json({
    success: true,
    data: await rum.pagePerformance(r.activeOrganizationId, req.params.projectId, {
      device: qs.device, browser: qs.browser, release: qs.release, from: qs.from, to: qs.to, appId: qs.appId, environmentId: qs.environmentId,
    }),
  });
}));

// Deploys (AUT-428).
staff.get('/projects/:projectId/deploys', requireAnyPermission([M.RELEASE.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await deploys.listDeploys(r.activeOrganizationId, req.params.projectId) });
}));
staff.get('/projects/:projectId/deploys/:deployId', requireAnyPermission([M.RELEASE.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await deploys.getDeploy(r.activeOrganizationId, req.params.projectId, req.params.deployId) });
}));
staff.get('/projects/:projectId/deploy-timeline', requireAnyPermission([M.RELEASE.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await deploys.deployTimeline(r.activeOrganizationId, req.params.projectId, String(req.query.range ?? '24h')) });
}));
staff.put(
  '/projects/:projectId/deploy-settings',
  requireAnyPermission(manageProject),
  describeBody(z.object({ branches: z.array(z.string()).max(20).describe('GitHub branches whose pushes count as deploys; empty means the default branch') })),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    res.json({ success: true, data: await deploys.setDeployBranches(r.activeOrganizationId, req.params.projectId, (req.body ?? {}).branches) });
  })
);

// Mobile crash reporting (AUT-432): crash-free sessions and users per release, top crashes by device and OS.
staff.get('/projects/:projectId/mobile-health', requireAnyPermission([M.ERROR.READ, M.LIVE.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  const q = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await mobileHealth(r.activeOrganizationId, req.params.projectId, { range: q.range, appId: q.appId, release: q.release }) });
}));

// SLOs, long-term uptime and monthly client reports (AUT-431).
const sloBody = z.object({
  name: z.string().max(120).optional().describe('Name shown on the dashboard; defaults to the objective, e.g. "99.9% uptime"'),
  kind: z.enum(slo.SLO_KINDS as unknown as [string, ...string[]]).describe('uptime: checks that passed; latency: requests at or under thresholdMs; error_rate: requests without a 5xx'),
  target: z.number().min(1).max(100).optional().describe('Share that must be good, in percent. Defaults: uptime 99.9, latency 95 (p95), error_rate 99 (errors under 1%)'),
  maxErrorPercent: z.number().min(0).max(99).optional().describe('For error_rate, instead of target: the highest error rate allowed, e.g. 1'),
  thresholdMs: z.number().int().min(1).max(600000).optional().describe('For latency: the response time limit in ms (default 2000)'),
  checkId: z.string().nullable().optional().describe('For uptime: one uptime check; empty means every check in the project'),
  appId: z.string().nullable().optional().describe('For latency and error_rate: one app; empty means the whole project'),
  enabled: z.boolean().optional(),
});
staff.get('/projects/:projectId/slos', requireAnyPermission([M.UPTIME.READ, M.PERF.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await slo.listSlos(r.activeOrganizationId, req.params.projectId, req.query.month ? String(req.query.month) : undefined) });
}));
staff.post('/projects/:projectId/slos', requireAnyPermission(manageUptime), describeBody(sloBody), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.status(201).json({ success: true, data: await slo.createSlo(r.activeOrganizationId, req.params.projectId, req.body ?? {}) });
}));
staff.patch('/projects/:projectId/slos/:sloId', requireAnyPermission(manageUptime), describeBody(sloBody.partial()), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await slo.updateSlo(r.activeOrganizationId, req.params.projectId, req.params.sloId, req.body ?? {}) });
}));
staff.delete('/projects/:projectId/slos/:sloId', requireAnyPermission(manageUptime), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await slo.deleteSlo(r.activeOrganizationId, req.params.projectId, req.params.sloId) });
}));
staff.get('/projects/:projectId/uptime-history', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  const q = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await slo.uptimeHistory(r.activeOrganizationId, req.params.projectId, { from: q.from, to: q.to, checkId: q.checkId }) });
}));
staff.get('/uptime-reports/clients', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await slo.uptimeReportClients(r.activeOrganizationId) });
}));
staff.get('/uptime-reports/clients/:accountId', requireAnyPermission([M.UPTIME.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  const month = req.query.month ? String(req.query.month) : undefined;
  if (String(req.query.format ?? '') === 'pdf') {
    const { pdf, filename } = await slo.clientUptimeReportPdf(r.activeOrganizationId, req.params.accountId, month);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(pdf);
    return;
  }
  res.json({ success: true, data: await slo.clientUptimeReport(r.activeOrganizationId, req.params.accountId, month) });
}));
staff.post(
  '/uptime-reports/clients/:accountId/email',
  requireAnyPermission(manageUptime),
  describeBody(
    z.object({
      to: z.union([z.string(), z.array(z.string()).max(10)]).describe('Email addresses to send the PDF report to'),
      month: z.string().optional().describe('YYYY-MM; defaults to this month'),
      message: z.string().max(2000).optional().describe('A note above the summary'),
    })
  ),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    res.json({ success: true, data: await slo.emailClientUptimeReport(r.activeOrganizationId, req.params.accountId, req.body ?? {}) });
  })
);

// Maintenance windows (AUT-433): alerts are held and uptime failures don't count while one is open.
const maintenanceBody = z.object({
  reason: z.string().max(300).describe('What the maintenance is for (required)'),
  startsAt: z.string().optional().describe('ISO start time; default now'),
  endsAt: z.string().optional().describe('ISO end time; or give minutes'),
  minutes: z.number().int().min(1).max(maintenance.MAX_WINDOW_MINUTES).optional().describe('Length in minutes when endsAt is not given (default 30)'),
  repeat: z.enum(maintenance.MAINTENANCE_REPEATS).optional().describe('none, daily or weekly'),
  repeatUntil: z.string().optional().describe('ISO time after which a repeating window stops'),
  environmentId: z.string().optional().describe('Only this environment; empty covers the whole project'),
  appId: z.string().optional().describe('Only this app'),
  checkId: z.string().optional().describe('Only this uptime check'),
  showOnStatusPage: z.boolean().optional().describe('Show as planned maintenance on status pages with these checks (default true)'),
});
staff.get('/projects/:projectId/maintenance', requireAnyPermission(readAlert), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await maintenance.listMaintenance(r.activeOrganizationId, req.params.projectId) });
}));
staff.post('/projects/:projectId/maintenance', requireAnyPermission(manageAlert), describeBody(maintenanceBody), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.status(201).json({ success: true, data: await maintenance.createMaintenance(r.activeOrganizationId, req.params.projectId, req.body ?? {}, r.user?.id) });
}));
staff.put('/projects/:projectId/maintenance/:windowId', requireAnyPermission(manageAlert), describeBody(maintenanceBody), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await maintenance.updateMaintenance(r.activeOrganizationId, req.params.projectId, req.params.windowId, req.body ?? {}) });
}));
staff.post('/projects/:projectId/maintenance/:windowId/end', requireAnyPermission(manageAlert), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await maintenance.endMaintenance(r.activeOrganizationId, req.params.projectId, req.params.windowId) });
}));
staff.delete('/projects/:projectId/maintenance/:windowId', requireAnyPermission(manageAlert), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await maintenance.deleteMaintenance(r.activeOrganizationId, req.params.projectId, req.params.windowId) });
}));

// Security monitoring for client apps (AUT-434).
staff.get('/projects/:projectId/security', requireAnyPermission(readAlert), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await security.securityOverview(r.activeOrganizationId, req.params.projectId, { appId: req.query.appId ? String(req.query.appId) : undefined, hours: req.query.hours ? String(req.query.hours) : undefined }) });
}));
staff.patch(
  '/projects/:projectId/security/flags/:flagId',
  requireAnyPermission(manageAlert),
  describeBody(z.object({ status: z.enum(['open', 'dismissed']).describe('Dismiss a flag that was checked, or open it again') })),
  asyncHandler(async (req, res) => {
    const r = req as typeof req & AuthedReq;
    res.json({ success: true, data: await security.setFlagStatus(r.activeOrganizationId, req.params.projectId, req.params.flagId, (req.body ?? {}).status) });
  })
);

// Server metrics (AUT-424).
staff.get('/projects/:projectId/servers', requireAnyPermission([M.PERF.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await metrics.listServers(r.activeOrganizationId, req.params.projectId) });
}));
staff.get('/projects/:projectId/servers/:serverId/metrics', requireAnyPermission([M.PERF.READ, ...read]), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await metrics.serverSeries(r.activeOrganizationId, req.params.projectId, req.params.serverId, String(req.query.range ?? '24h')) });
}));
staff.delete('/projects/:projectId/servers/:serverId', requireAnyPermission(manageApp), asyncHandler(async (req, res) => {
  const r = req as typeof req & AuthedReq;
  res.json({ success: true, data: await metrics.deleteServer(r.activeOrganizationId, req.params.projectId, req.params.serverId) });
}));

const ingest = Router();
ingest.post('/ingest/:kind', asyncHandler(ctrl.ingest));
const ping = (kind: heartbeats.PingKind) =>
  asyncHandler(async (req, res) => {
    const src = { ...(req.query as Record<string, unknown>), ...((req.body ?? {}) as Record<string, unknown>) };
    res.json({ success: true, data: await heartbeats.recordPing(req.params.token, kind, { durationMs: src.durationMs, message: src.message }) });
  });
ingest.all('/heartbeat/:token', ping('success'));
ingest.all('/heartbeat/:token/start', ping('start'));
ingest.all('/heartbeat/:token/success', ping('success'));
ingest.all('/heartbeat/:token/fail', ping('fail'));

export const monitorStaffRoutes = staff;
export const monitorIngestRoutes = ingest;
