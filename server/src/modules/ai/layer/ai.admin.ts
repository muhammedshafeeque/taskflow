/** Core → AI (AUT-111): the settings of a workspace, what was used, and the activity log. */
import { AI_PROVIDERS, activeProvider, configured, defaultModel, type AiProvider } from '../../../services/ai.service';
import { ApiError } from '../../../utils/ApiError';
import { encryptSecret } from '../../../utils/secretCrypto';
import { logAudit } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { assertCanTurnOn, saveSettings as saveAskSettings } from '../ask/ask.service';
import { GraphAccess, visibleSummaries, type RecordRef } from '../../links/links.service';
import { AI_FEATURES, featureOf, isAiFeature } from './ai.features';
import { featureOn, monthNow, providerOf, settingsOf, usedThisMonth, type AiActor } from './ai.layer';
import { AiActivity, AiSettings, AiUsage, AI_OUTCOMES } from './ai.models';
import { SENSITIVE_KINDS } from './ai.sensitive';

export async function getSettings(orgId: string) {
  const [s, used] = await Promise.all([settingsOf(orgId), usedThisMonth(orgId)]);
  const cfg = providerOf(s);
  const server = activeProvider();
  const onServer = configured().map((p) => p.provider);
  return {
    enabled: s.enabled,
    provider: s.provider,
    model: s.model,
    apiKeyLast4: s.apiKeyLast4 ?? null,
    regionNote: s.regionNote,
    monthlyTokens: s.monthlyTokens,
    warnPercent: s.warnPercent,
    extraFields: s.extraFields,
    logBodies: s.logBodies,
    keepDays: s.keepDays,
    /** What is used right now; null when the choice is not set up. */
    active: cfg ? { provider: cfg.provider, model: cfg.model } : null,
    serverProvider: server ? { provider: server.provider, model: server.model } : null,
    providers: AI_PROVIDERS.map((p) => ({ id: p, onServer: onServer.includes(p), defaultModel: defaultModel(p) })),
    used: used.total,
    neverSent: Object.entries(SENSITIVE_KINDS).filter(([k]) => k !== 'custom').map(([, label]) => label),
    features: await Promise.all(
      AI_FEATURES.map(async (f) => ({ key: f.key, label: f.label, description: f.description, sends: f.sends, enabled: await featureOn(orgId, { ...s, enabled: true }, f.key), monthlyTokens: s.features[f.key]?.monthlyTokens ?? null, used: used.byFeature.get(f.key) ?? 0 }))
    ),
  };
}

function tokens(v: unknown, what: string): number | null {
  if (v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000_000_000) throw new ApiError(400, `${what}: give a whole number of tokens, or leave it empty for no limit`);
  return n;
}
function whole(v: unknown, min: number, max: number, what: string): number {
  const n = v === null || v === '' ? NaN : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function saveSettings(actor: AiActor, body: Record<string, unknown>) {
  const { orgId } = actor;
  const now = await settingsOf(orgId);
  const $set: Record<string, unknown> = {};
  if (typeof body.enabled === 'boolean') $set.enabled = body.enabled;
  if (typeof body.logBodies === 'boolean') $set.logBodies = body.logBodies;
  if (body.regionNote !== undefined) $set.regionNote = String(body.regionNote ?? '').trim().slice(0, 300);
  if (body.monthlyTokens !== undefined) $set.monthlyTokens = tokens(body.monthlyTokens, 'Monthly limit');
  if (body.warnPercent !== undefined) $set.warnPercent = whole(body.warnPercent, 1, 100, 'The warning');
  if (body.keepDays !== undefined) $set.keepDays = whole(body.keepDays, 1, 3650, 'Days to keep the log');
  if (body.extraFields !== undefined) {
    if (!Array.isArray(body.extraFields)) throw new ApiError(400, 'Fields to hold back must be a list');
    const list = [...new Set(body.extraFields.map((f) => String(f).trim()).filter(Boolean))].slice(0, 100);
    if (list.some((f) => !/^[A-Za-z][A-Za-z0-9_ -]{0,60}$/.test(f))) throw new ApiError(400, 'Write each field as its name, such as marginPercent');
    $set.extraFields = list;
  }

  let provider = now.provider;
  if (body.provider !== undefined) {
    provider = (body.provider || null) as AiProvider | null;
    if (provider && !AI_PROVIDERS.includes(provider)) throw new ApiError(400, 'Unknown AI provider');
    $set.provider = provider;
  }
  if (body.model !== undefined) {
    const model = String(body.model ?? '').trim();
    if (model && !/^[\w./:@-]{2,100}$/.test(model)) throw new ApiError(400, 'That is not a model name');
    $set.model = model;
  } else if (provider !== now.provider) $set.model = '';
  const key = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (key) {
    if (!provider) throw new ApiError(400, 'Choose the provider your key belongs to');
    if (key.length < 8 || key.length > 500 || /\s/.test(key)) throw new ApiError(400, 'That is not a valid key');
    Object.assign($set, { apiKeyEnc: encryptSecret(key), apiKeyLast4: key.slice(-4) });
    // A key is never used with a provider it was not entered for.
  } else if (body.apiKey === null || provider !== now.provider) Object.assign($set, { apiKeyEnc: null, apiKeyLast4: null });
  if (provider && !providerOf({ ...now, ...$set })) throw new ApiError(400, 'The server has no key for this provider, so enter your own');

  const features = structuredClone(now.features);
  let ask: boolean | undefined;
  if (body.features !== undefined) {
    if (!Array.isArray(body.features)) throw new ApiError(400, 'Features must be a list');
    for (const f of body.features as Array<Record<string, unknown>>) {
      if (!isAiFeature(f?.key)) throw new ApiError(400, 'Unknown AI feature');
      const one = (features[f.key] ??= {});
      if (f.monthlyTokens !== undefined) one.monthlyTokens = tokens(f.monthlyTokens, featureOf(f.key)!.label);
      if (typeof f.enabled !== 'boolean') continue;
      if (f.key === 'ask') ask = f.enabled;
      else one.enabled = f.enabled;
    }
    $set.features = features;
  }
  const before = await featureOn(orgId, { ...now, enabled: true }, 'ask');
  if (ask && !before) await assertCanTurnOn(orgId, providerOf({ ...now, ...$set }));
  // A new limit warns again.
  if (body.monthlyTokens !== undefined || body.warnPercent !== undefined || body.features !== undefined) $set.warned = [];
  await AiSettings.updateOne({ taskflowOrganizationId: orgId }, { $set: { ...$set, updatedBy: actor.userId } }, { upsert: true });
  const { apiKeyEnc: _secret, warned: _warned, ...said } = $set;
  logAudit({ userId: actor.userId, action: 'ai.settings', resourceType: 'ai_settings', resourceId: orgId, meta: { ...said, ...(key ? { apiKeyChanged: true } : {}) } });
  if (ask !== undefined && ask !== before) await saveAskSettings(orgId, { enabled: ask }, actor.userId);
  return getSettings(orgId);
}

/** Tokens per month for half a year, and this month per feature and person. */
export async function getUsage(orgId: string) {
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 5 + i, 1)).toISOString().slice(0, 7);
  });
  const rows = await AiUsage.find({ taskflowOrganizationId: orgId, month: { $in: months } }).lean();
  const people = new Map((await User.find({ _id: { $in: [...new Set(rows.filter((r) => r.userId).map((r) => String(r.userId)))] } }).select('name').lean()).map((u) => [String(u._id), u.name]));
  const mine = rows.filter((r) => r.month === monthNow());
  const by = (key: (r: (typeof rows)[number]) => string, label: (k: string) => string) => {
    const out = new Map<string, { label: string; calls: number; tokens: number }>();
    for (const r of mine) {
      const k = key(r);
      const row = out.get(k) ?? { label: label(k), calls: 0, tokens: 0 };
      row.calls += r.calls;
      row.tokens += r.tokens;
      out.set(k, row);
    }
    return [...out.values()].sort((a, b) => b.tokens - a.tokens);
  };
  return {
    months: months.map((m) => ({ month: m, tokens: rows.filter((r) => r.month === m).reduce((n, r) => n + r.tokens, 0) })),
    features: by((r) => r.feature, (k) => featureOf(k)?.label ?? k),
    people: by((r) => String(r.userId), (k) => (k === 'null' ? 'Customers and automatic work' : people.get(k) ?? 'Former user')).slice(0, 50),
  };
}

const PER_PAGE = 50;
/** Who used what, newest first. Records are named only when the reader may open them. */
export async function listActivity(actor: AiActor, query: Record<string, unknown>) {
  const filter: Record<string, unknown> = { taskflowOrganizationId: actor.orgId };
  if (isAiFeature(query.feature)) filter.feature = query.feature;
  if (typeof query.userId === 'string' && /^[a-f0-9]{24}$/i.test(query.userId)) filter.userId = query.userId;
  if (query.outcome === 'none') filter.outcome = null;
  else if (AI_OUTCOMES.some((o) => o === query.outcome)) filter.outcome = query.outcome;
  if (query.status === 'failed') filter.status = 'failed';
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const [total, rows, withBody] = await Promise.all([
    AiActivity.countDocuments(filter),
    AiActivity.find(filter).sort({ createdAt: -1 }).skip((page - 1) * PER_PAGE).limit(PER_PAGE).populate('userId', 'name').lean(),
    AiActivity.find({ ...filter, reply: { $type: 'string' } }).sort({ createdAt: -1 }).limit(page * PER_PAGE).distinct('_id'),
  ]);
  const stored = new Set(withBody.map(String));
  const seen = await visibleSummaries(GraphAccess.for(actor.orgId, actor), rows.flatMap((r) => r.records) as RecordRef[]);
  return {
    total, page, pages: Math.max(1, Math.ceil(total / PER_PAGE)),
    rows: rows.map((r) => ({
      id: String(r._id), at: r.createdAt, person: r.service ?? (r.userId as unknown as { name?: string } | null)?.name ?? 'Former user', feature: featureOf(r.feature)?.label ?? r.feature,
      records: r.records.map((x) => { const s = seen.get(`${x.type}:${x.id}`); return { type: x.type, title: s?.title ?? null, link: s?.link ?? null }; }),
      provider: r.provider, model: r.model, ownKey: r.ownKey, tokensIn: r.tokensIn, tokensOut: r.tokensOut, masked: r.masked, status: r.status, error: r.error ?? null, outcome: r.outcome, hasBody: stored.has(String(r._id)),
    })),
  };
}

/** The stored text of one use. Needs access to the records it was made from, and looking is itself logged. */
export async function readBody(actor: AiActor, id: string) {
  const row = /^[a-f0-9]{24}$/i.test(id) ? await AiActivity.findOne({ _id: id, taskflowOrganizationId: actor.orgId }).select('+prompt +reply').lean() : null;
  if (!row || row.reply === undefined) throw new ApiError(404, 'No text was kept for this');
  const seen = await visibleSummaries(GraphAccess.for(actor.orgId, actor), row.records as RecordRef[]);
  if (row.records.some((r) => !seen.has(`${r.type}:${r.id}`))) throw new ApiError(403, 'You can read this only if you can open the record it is about');
  logAudit({ userId: actor.userId, action: 'ai.activity.read', resourceType: 'ai_activity', resourceId: id });
  return { prompt: row.prompt ?? '', reply: row.reply };
}
