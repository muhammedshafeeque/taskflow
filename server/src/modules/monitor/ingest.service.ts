import crypto from 'crypto';
import {
  MonitorCustomEvent,
  MonitorErrorEvent,
  MonitorErrorGroup,
  MonitorHttpCall,
  MonitorLog,
  MonitorPresence,
  MonitorRelease,
  MonitorTransaction,
  MonitorVital,
} from './monitor.models';
import { emitLive, rateLimitKey, resolveAppByKey } from './setup.service';
import { evaluateMonitorAlerts } from './alert.service';
import { pageOnCall } from './onCall.service';
import { ApiError } from '../../utils/ApiError';
import { ingestMetrics } from './metrics.service';
import { spanFields } from './tracing.service';
import { maybeAutoTicket } from './incidents.service';
import { parseDeployBody, recordDeploy, tagGroupWithDeploy } from './deploys.service';
import { RUM_VITALS, vitalContext } from './rum.service';
import { maintenanceFromKey } from './maintenance.service';
import { authEventOf, noteDeniedCall, normalizeIp, recordAuthEvent } from './security.service';
import { errorKindOf, eventTime, isFatal, markSessionCrashed, parseDevice, recordSession } from './mobile.service';

function fingerprint(type: string, message: string, stack?: string): string {
  const top = (stack || '').split('\n').slice(0, 3).join('\n');
  return crypto.createHash('sha1').update(`${type}|${message}|${top}`).digest('hex');
}

async function noteRelease(app: {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  environmentId: unknown;
}, version?: string) {
  const v = String(version || '').trim();
  if (!v) return false;
  const res = await MonitorRelease.updateOne(
    { appId: app._id, version: v },
    {
      $setOnInsert: {
        taskflowOrganizationId: app.taskflowOrganizationId,
        projectId: app.projectId,
        environmentId: app.environmentId,
        appId: app._id,
        version: v,
        firstSeen: new Date(),
      },
    },
    { upsert: true }
  );
  return res.upsertedCount > 0;
}

export async function ingestWithKey(plainKey: string, kind: string, body: Record<string, unknown>) {
  const app = await resolveAppByKey(plainKey);
  if (!app) throw new ApiError(401, 'Invalid monitor key');
  if (!rateLimitKey(app.keyHash)) throw new ApiError(429, 'Rate limit exceeded');
  const base = {
    taskflowOrganizationId: app.taskflowOrganizationId,
    projectId: app.projectId,
    environmentId: app.environmentId,
    appId: app._id,
  };
  const release = body.release ? String(body.release) : undefined;
  await noteRelease(app, release);
  const envId = String(app.environmentId);
  const projectId = String(app.projectId);

  if (kind === 'logs') {
    const message = String(body.message ?? '').slice(0, 8000);
    if (!message) throw new ApiError(400, 'message is required');
    const doc = await MonitorLog.create({
      ...base,
      level: String(body.level ?? 'info').slice(0, 20),
      message,
      release,
      meta: body.meta,
      timestamp: body.timestamp ? new Date(String(body.timestamp)) : new Date(),
    });
    emitLive(projectId, envId, 'log', doc.toObject());
    evaluateMonitorAlerts({
      kind: 'logs',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      fields: { message, level: String(doc.level), release: release || '' },
    });
    return { ok: true, id: String(doc._id) };
  }

  if (kind === 'errors') {
    const message = String(body.message ?? 'Error').slice(0, 4000);
    const type = String(body.type ?? 'Error');
    const stack = body.stack ? String(body.stack).slice(0, 16000) : undefined;
    const fp = fingerprint(type, message, stack);
    // Mobile crashes and ANRs carry the device and build, and may arrive on the next launch with their own time (AUT-432).
    const errorKind = errorKindOf(body.kind);
    const fatal = isFatal(errorKind, body.fatal);
    const at = eventTime(body.timestamp);
    const ev = await MonitorErrorEvent.create({
      ...base,
      fingerprint: fp,
      type,
      message,
      stack,
      kind: errorKind,
      release,
      breadcrumbs: Array.isArray(body.breadcrumbs) ? body.breadcrumbs.slice(0, 50) : [],
      userAgent: body.userAgent ? String(body.userAgent).slice(0, 500) : undefined,
      ...(fatal ? { fatal: true } : {}),
      device: parseDevice(body.device),
      build: body.build ? String(body.build).slice(0, 60) : undefined,
      sessionId: body.sessionId ? String(body.sessionId).slice(0, 100) : undefined,
      userId: body.userId ? String(body.userId).slice(0, 200) : undefined,
      timestamp: at,
    });
    if (fatal) void markSessionCrashed(app, body, errorKind, at).catch((err) => console.error('monitor session crash:', err));
    const group = await MonitorErrorGroup.findOneAndUpdate(
      { appId: app._id, fingerprint: fp },
      {
        $setOnInsert: {
          ...base,
          fingerprint: fp,
          type,
          message,
          kind: ev.kind,
          firstSeen: new Date(),
          status: 'open',
        },
        // sampleStack only in $set — cannot also appear in $setOnInsert (ConflictingUpdateOperators)
        $set: {
          lastSeen: new Date(),
          ...(stack ? { sampleStack: stack } : {}),
        },
        $inc: { count: 1 },
      },
      { upsert: true, new: true }
    );
    emitLive(projectId, envId, 'error', { fingerprint: fp, message });
    // A new group remembers the deploy it first appeared after (AUT-428).
    if (group && group.count === 1) {
      void tagGroupWithDeploy(group._id, app.projectId, app._id, new Date()).catch((err) => console.error('monitor deploy tag:', err));
    }
    // A resolved error that happens again is a regression: reopen it.
    let regressed = false;
    if (group?.status === 'resolved') {
      regressed = true;
      await MonitorErrorGroup.updateOne(
        { _id: group._id },
        { $set: { status: 'open', regressedAt: new Date(), acknowledgedAt: null, acknowledgedBy: null } }
      );
    }
    const snoozed = Boolean(!regressed && group?.snoozedUntil && new Date(group.snoozedUntil) > new Date());
    if (!snoozed && ((group?.count ?? 0) === 1 || regressed)) {
      void pageOnCall({
        projectId,
        title: regressed ? `Regression: ${message}` : `New error: ${message}`,
        body: `${type || 'Error'} in ${app.name ?? 'app'}`,
        link: `/monitor/${projectId}/errors?group=${group?._id}`,
        dedupeKey: `error:${fp}`,
        scope: { environmentId: envId, appId: String(app._id) },
      });
    }
    if (!snoozed) evaluateMonitorAlerts({
      kind: 'errors',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      // Regressions alert like brand-new errors.
      isNewErrorGroup: (group?.count ?? 0) === 1 || regressed,
      isRegression: regressed,
      fields: { message: regressed ? `[regression] ${message}` : message, type, release: release || '', fingerprint: fp },
    });
    // A rule can raise a ticket on its own once a new group reaches its count (AUT-426).
    if (group && !group.linkedIssueId && !snoozed) {
      void maybeAutoTicket({ orgId: String(app.taskflowOrganizationId), projectId, groupId: String(group._id), count: group.count }).catch((err) =>
        console.error('monitor auto ticket:', err)
      );
    }
    return { ok: true, id: String(ev._id), fingerprint: fp };
  }

  if (kind === 'sessions') {
    // A mobile app run, for crash-free sessions and users (AUT-432).
    return recordSession(app, body);
  }

  if (kind === 'presence') {
    const sessionId = String(body.sessionId ?? '').trim();
    if (!sessionId) throw new ApiError(400, 'sessionId is required');
    await MonitorPresence.findOneAndUpdate(
      { appId: app._id, sessionId },
      {
        $set: {
          ...base,
          sessionId,
          userId: body.userId ? String(body.userId) : undefined,
          page: body.page ? String(body.page).slice(0, 500) : undefined,
          userAgent: body.userAgent ? String(body.userAgent).slice(0, 500) : undefined,
          lastSeen: new Date(),
        },
      },
      { upsert: true }
    );
    emitLive(projectId, envId, 'presence', { sessionId });
    return { ok: true };
  }

  if (kind === 'transactions') {
    const name = String(body.name ?? '').trim();
    if (!name) throw new ApiError(400, 'name is required');
    const durationMs = Number(body.durationMs ?? 0);
    const doc = await MonitorTransaction.create({
      ...base,
      name: name.slice(0, 300),
      durationMs,
      status: body.status ? String(body.status) : undefined,
      release,
      ...spanFields(body.spans, durationMs, body.traceId),
      ...(Number(body.droppedSpans) > 0 ? { droppedSpans: Number(body.droppedSpans) } : {}),
    });
    emitLive(projectId, envId, 'transaction', { name, durationMs: doc.durationMs });
    evaluateMonitorAlerts({
      kind: 'transactions',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      fields: { name, durationMs: String(doc.durationMs), status: String(doc.status || ''), release: release || '', message: name },
    });
    return { ok: true, id: String(doc._id) };
  }

  if (kind === 'http') {
    const url = String(body.url ?? '').slice(0, 2000);
    if (!url) throw new ApiError(400, 'url is required');
    const doc = await MonitorHttpCall.create({
      ...base,
      method: String(body.method ?? 'GET').slice(0, 10),
      url,
      status: body.status != null ? Number(body.status) : undefined,
      durationMs: body.durationMs != null ? Number(body.durationMs) : undefined,
      direction: body.direction === 'in' ? 'in' : 'out',
      release,
      // The caller's IP on incoming calls, for 401/403 bursts (AUT-434).
      ...(body.direction === 'in' && normalizeIp(body.ip) ? { ip: normalizeIp(body.ip) } : {}),
    });
    emitLive(projectId, envId, 'http', { url, status: doc.status });
    evaluateMonitorAlerts({
      kind: 'http',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      fields: {
        url,
        method: String(doc.method),
        status: String(doc.status ?? ''),
        durationMs: String(doc.durationMs ?? ''),
        message: url,
        release: release || '',
        direction: String(doc.direction),
        ip: doc.ip ? String(doc.ip) : '',
      },
    });
    if (doc.ip) void noteDeniedCall(app, { ip: doc.ip, status: doc.status ?? undefined, direction: doc.direction }).catch((err) => console.error('monitor security:', err));
    return { ok: true, id: String(doc._id) };
  }

  if (kind === 'vitals') {
    const name = String(body.name ?? '').toLowerCase();
    if (!(RUM_VITALS as readonly string[]).includes(name)) throw new ApiError(400, 'Invalid vital name');
    const vctx = vitalContext(body);
    const doc = await MonitorVital.create({
      ...base,
      name,
      value: Number(body.value ?? 0),
      release,
      ...vctx,
    });
    emitLive(projectId, envId, 'vital', { name, value: doc.value });
    evaluateMonitorAlerts({
      kind: 'vitals',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      fields: { vitalName: name, vitalValue: String(doc.value), page: vctx.page ?? '', device: vctx.device, message: `${name}=${doc.value}${vctx.page ? ` on ${vctx.page}` : ''}`, release: release || '' },
    });
    return { ok: true, id: String(doc._id) };
  }

  if (kind === 'auth') {
    // Sign-in events for security monitoring (AUT-434).
    return recordAuthEvent(app, body);
  }

  if (kind === 'events') {
    const name = String(body.name ?? '').trim();
    if (!name) throw new ApiError(400, 'name is required');
    // Reserved names auth.login_success, auth.login_failure and auth.password_reset also feed security monitoring (AUT-434).
    if (/^auth\./i.test(name) && authEventOf(name)) {
      const props = (body.props && typeof body.props === 'object' ? body.props : {}) as Record<string, unknown>;
      void recordAuthEvent(app, { ...props, event: name, userId: props.userId ?? body.userId, ip: props.ip ?? body.ip, userAgent: props.userAgent ?? body.userAgent }).catch((err) =>
        console.error('monitor auth event:', err)
      );
    }
    const doc = await MonitorCustomEvent.create({
      ...base,
      name: name.slice(0, 120),
      props: body.props,
      release,
    });
    emitLive(projectId, envId, 'event', { name });
    evaluateMonitorAlerts({
      kind: 'events',
      orgId: String(app.taskflowOrganizationId),
      projectId,
      environmentId: envId,
      appId: String(app._id),
      fields: { eventName: name, name, message: name, release: release || '' },
    });
    return { ok: true, id: String(doc._id) };
  }

  if (kind === 'releases') {
    const version = String(body.version ?? body.release ?? '').trim();
    if (!version) throw new ApiError(400, 'version is required');
    const isNew = await noteRelease(app, version);
    if (isNew) {
      evaluateMonitorAlerts({
        kind: 'releases',
        orgId: String(app.taskflowOrganizationId),
        projectId,
        environmentId: envId,
        appId: String(app._id),
        fields: { release: version, version, message: version },
      });
    }
    return { ok: true, version };
  }

  if (kind === 'deploys') {
    // A deploy from CI (AUT-428): commit, branch, author, message and environment.
    const input = parseDeployBody(body);
    const d = await recordDeploy({ orgId: app.taskflowOrganizationId, projectId: app.projectId, environmentId: app.environmentId, appId: app._id }, { ...input, source: 'ci' });
    if (input.release) await noteRelease(app, input.release);
    return { ok: true, id: String(d?._id ?? '') };
  }

  if (kind === 'maintenance') {
    // A deploy script opens (or ends) a maintenance window for N minutes (AUT-433).
    return maintenanceFromKey(app, body);
  }

  if (kind === 'metrics') {
    // Server metrics from the monitor agent (AUT-424).
    return ingestMetrics(app, body);
  }

  throw new ApiError(404, 'Unknown ingest type');
}
