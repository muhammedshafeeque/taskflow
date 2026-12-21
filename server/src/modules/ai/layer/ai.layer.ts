/**
 * The one way from Atrium to an AI provider (AUT-111). Every call is checked against the workspace's settings, the
 * person's permission, the records they may open and the token limits; private details are held back; and what was
 * used is logged. AI text is always a suggestion: nothing here writes to a business record.
 */
import mongoose from 'mongoose';
import { activeProvider, callModel, configured, defaultModel, extractJson, type ModelFile, type ProviderConfig, type Usage } from '../../../services/ai.service';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { ApiError } from '../../../utils/ApiError';
import { decryptSecret } from '../../../utils/secretCrypto';
import { usersWithPermission } from '../../auth/usersWithPermission';
import { GraphAccess, visibleSummaries, type RecordRef } from '../../links/links.service';
import { notifyUsers } from '../../notifications/domainNotify';
import { AskSettings } from '../ask/ask.models';
import { startChat, type Chat, type ToolSpec } from '../ask/ask.provider';
import { AI_FEATURES, featureOf, startsOff, type AiFeature } from './ai.features';
import { AiActivity, AiSettings, AiUsage, type AiOutcome, type IAiSettings } from './ai.models';
import { Redactor, STAND_IN_NOTE, type MaskedCounts } from './ai.sensitive';

const A = TASK_FLOW_PERMISSIONS.TASKFLOW.AI;
export type AiActor = { userId: string; permissions: string[]; orgId: string };
/**
 * AI used without a signed-in person: a customer in the portal, or automatic triage (AUT-112). There is no permission
 * or access to check, so the caller passes only text that whoever reads the answer may see. All else is the same.
 */
export type AiService = { service: string; orgId: string };
type Caller = AiActor | AiService;
const personOf = (c: Caller): AiActor | null => ('service' in c ? null : c);

// ── Settings ─────────────────────────────────────────────────────────────

export type Settings = Omit<IAiSettings, 'taskflowOrganizationId' | 'updatedBy'>;
export const DEFAULTS: Settings = {
  enabled: true, provider: null, model: '', apiKeyEnc: null, apiKeyLast4: null, regionNote: '', monthlyTokens: null, warnPercent: 80, features: {}, extraFields: [], logBodies: false, keepDays: 180, warned: [],
};
export async function settingsOf(orgId: string): Promise<Settings> {
  const s = await AiSettings.findOne({ taskflowOrganizationId: orgId }).select('+apiKeyEnc').lean();
  return { ...DEFAULTS, ...s, features: s?.features ?? {} };
}

/** The provider this workspace uses. null when none is set up; never another one than was chosen. */
export function providerOf(s: Settings): ProviderConfig | null {
  if (!s.provider) {
    const cfg = activeProvider();
    return cfg && s.model ? { ...cfg, model: s.model } : cfg;
  }
  const model = s.model || undefined;
  if (s.apiKeyEnc) {
    let apiKey: string;
    try {
      apiKey = decryptSecret(s.apiKeyEnc);
    } catch {
      return null;
    }
    return { provider: s.provider, apiKey, model: model ?? defaultModel(s.provider) };
  }
  const cfg = configured().find((p) => p.provider === s.provider);
  return cfg ? { ...cfg, model: model ?? cfg.model } : null;
}

export async function featureOn(orgId: string, s: Settings, feature: AiFeature): Promise<boolean> {
  if (!s.enabled) return false;
  // Asked questions can touch every module, so that one starts off and keeps its own switch (AUT-104).
  if (feature === 'ask') return Boolean((await AskSettings.findOne({ taskflowOrganizationId: orgId }).select('enabled').lean())?.enabled);
  return s.features[feature]?.enabled ?? !startsOff(feature);
}

/** Why this person cannot use a feature now, or null. Does not look at the limits. */
async function whyNot(actor: Caller, s: Settings, feature: AiFeature): Promise<ApiError | null> {
  const person = personOf(actor);
  if (person && !userHasPermission(person.permissions, A.USE)) return new ApiError(403, "You don't have permission to use AI. An admin can give it to your role");
  if (!providerOf(s)) return new ApiError(503, s.provider ? 'The AI provider chosen for this workspace is not set up. An admin can check it in Core, AI' : 'AI is not set up on this server');
  if (!s.enabled) return new ApiError(403, 'AI is turned off in this workspace');
  if (!(await featureOn(actor.orgId, s, feature))) return new ApiError(403, `${featureOf(feature)!.label} is turned off in this workspace. An admin can turn it on in Core, AI`);
  return null;
}

export const usable = async (actor: Caller, feature: AiFeature) => (await whyNot(actor, await settingsOf(actor.orgId), feature)) === null;
/** For callers that take sensitive fields out of records before the text is written. */
export const redactorFor = async (orgId: string) => new Redactor((await settingsOf(orgId)).extraFields);

/** For the screens: what this person can use, and who processes it. */
export async function aiStatus(actor: AiActor) {
  const s = await settingsOf(actor.orgId);
  const cfg = providerOf(s);
  const features = Object.fromEntries(await Promise.all(AI_FEATURES.map(async (f) => [f.key, (await whyNot(actor, s, f.key))?.message ?? null] as const))) as Record<AiFeature, string | null>;
  return { enabled: Object.values(features).some((v) => v === null), provider: cfg?.provider ?? null, model: cfg?.model ?? null, regionNote: s.regionNote, /** null = ready to use, else why not. */ features };
}

// ── Limits ───────────────────────────────────────────────────────────────

export const monthNow = () => new Date().toISOString().slice(0, 7);
/** What counts towards a limit. Text the provider reads again from its cache does not. */
const billable = (u: Usage) => u.input + u.output + u.cacheWrite;

export async function usedThisMonth(orgId: string): Promise<{ total: number; byFeature: Map<string, number> }> {
  const rows = await AiUsage.aggregate<{ _id: string; tokens: number }>([
    { $match: { taskflowOrganizationId: new mongoose.Types.ObjectId(orgId), month: monthNow() } },
    { $group: { _id: '$feature', tokens: { $sum: '$tokens' } } },
  ]);
  return { total: rows.reduce((n, r) => n + r.tokens, 0), byFeature: new Map(rows.map((r) => [r._id, r.tokens])) };
}

type Limit = { key: string; what: string; used: number; limit: number };
async function limitsFor(orgId: string, s: Settings, feature: AiFeature): Promise<Limit[]> {
  const own = s.features[feature]?.monthlyTokens ?? null;
  if (s.monthlyTokens === null && own === null) return [];
  const used = await usedThisMonth(orgId);
  return [
    ...(s.monthlyTokens !== null ? [{ key: 'workspace', what: 'This workspace', used: used.total, limit: s.monthlyTokens }] : []),
    ...(own !== null ? [{ key: feature, what: featureOf(feature)!.label, used: used.byFeature.get(feature) ?? 0, limit: own }] : []),
  ];
}

async function assertWithinLimits(orgId: string, s: Settings, feature: AiFeature) {
  const over = (await limitsFor(orgId, s, feature)).find((l) => l.used >= l.limit);
  if (over) throw new ApiError(429, `${over.what} has used its AI limit for this month. An admin can raise it in Core, AI`);
}

/** Counts a call, and tells the people who manage AI once a month when a limit comes near. */
async function count(actor: Caller, s: Settings, feature: AiFeature, usage: Usage, calls: number) {
  await AiUsage.updateOne({ taskflowOrganizationId: actor.orgId, month: monthNow(), feature, userId: personOf(actor)?.userId ?? null }, { $inc: { calls, tokens: billable(usage) } }, { upsert: true });
  for (const l of await limitsFor(actor.orgId, s, feature)) {
    if (l.used < (l.limit * s.warnPercent) / 100) continue;
    const full = l.used >= l.limit;
    const mark = `${monthNow()}:${l.key}:${full ? 'full' : 'near'}`;
    const first = await AiSettings.updateOne({ taskflowOrganizationId: actor.orgId, warned: { $ne: mark } }, { $push: { warned: { $each: [mark], $slice: -50 } } });
    if (!first.modifiedCount) continue;
    await notifyUsers(await usersWithPermission(A.MANAGE, actor.orgId), 'ai_limit', {
      title: full ? `${l.what} reached its AI limit for this month` : `${l.what} has used ${Math.floor((l.used / l.limit) * 100)}% of its AI limit`,
      body: `${l.used.toLocaleString('en')} of ${l.limit.toLocaleString('en')} tokens.${full ? ' AI is stopped there until next month, or until the limit is raised.' : ''}`,
      link: '/core/ai',
    });
  }
}

// ── Records ──────────────────────────────────────────────────────────────

/** Only records the person may open reach a prompt. Refuses the lot when one of them is out of reach. */
export async function aiContextFor(actor: AiActor, records: RecordRef[]) {
  const seen = await visibleSummaries(GraphAccess.for(actor.orgId, actor), records);
  if (records.some((r) => !seen.has(`${r.type}:${r.id}`))) throw new ApiError(404, 'Record not found');
  return records.map((r) => seen.get(`${r.type}:${r.id}`)!);
}

// ── Calls ────────────────────────────────────────────────────────────────

/** Goes with every AI text, for the "Why?" next to it. */
export type AiNote = { id: string; provider: string; model: string; used: string[]; masked: MaskedCounts; regionNote: string };
/** What the prompt is made from: records the person must be able to open, and the same in words. */
type Source = { feature: AiFeature; records: RecordRef[]; used: string[] };

type Ready = { settings: Settings; cfg: ProviderConfig };
/** Whether this person can use this feature now. Throws a readable reason when not. */
export async function assertAi(actor: Caller, feature: AiFeature): Promise<Ready> {
  const settings = await settingsOf(actor.orgId);
  const no = await whyNot(actor, settings, feature);
  if (no) throw no;
  await assertWithinLimits(actor.orgId, settings, feature);
  return { settings, cfg: providerOf(settings)! };
}

async function begin(actor: Caller, { settings, cfg }: Ready, src: Source) {
  return AiActivity.create({
    taskflowOrganizationId: actor.orgId, ...('service' in actor ? { service: actor.service } : { userId: actor.userId }), feature: src.feature, records: src.records, used: src.used, provider: cfg.provider, model: cfg.model, ownKey: Boolean(settings.apiKeyEnc),
    expiresAt: new Date(Date.now() + settings.keepDays * 86_400_000),
  });
}
const reason = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong');

/** One request. The answer comes back with the real values in place of the stand-ins. */
/** `files`: photos or PDFs the model reads as they are (AUT-117). They cannot be masked, so a feature that sends them says so in AI_FEATURES. */
export async function runAi(actor: Caller, opts: Source & { system: string; user: string; maxTokens?: number; json?: boolean; files?: ModelFile[] }): Promise<{ text: string; ai: AiNote }> {
  const ready = await assertAi(actor, opts.feature);
  const { settings, cfg } = ready;
  const person = personOf(actor);
  if (person) await aiContextFor(person, opts.records);
  const redactor = new Redactor(settings.extraFields);
  const user = redactor.mask(opts.user);
  const system = `${redactor.mask(opts.system)}${Object.keys(redactor.counts).length ? `\n\n${STAND_IN_NOTE}` : ''}`;
  const row = await begin(actor, ready, opts);
  const save = (set: Record<string, unknown>) => AiActivity.updateOne({ _id: row._id }, { $set: { masked: redactor.counts, ...set } });
  const bodies = settings.logBodies && !featureOf(opts.feature)!.personal;
  try {
    const reply = await callModel(cfg, { system, user, maxTokens: opts.maxTokens ?? 4000, json: Boolean(opts.json), files: opts.files });
    await count(actor, settings, opts.feature, reply.usage, 1);
    const tokens = { tokensIn: reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite, tokensOut: reply.usage.output, model: reply.model };
    await save({ ...tokens, status: reply.refused ? 'failed' : 'done', ...(reply.refused ? { error: 'The AI declined this request' } : {}), ...(bodies ? { prompt: `${system}\n\n${user}`, reply: reply.text } : {}) });
    if (reply.refused) throw new ApiError(422, 'The AI declined this request.');
    return { text: redactor.restore(reply.text), ai: { id: String(row._id), provider: cfg.provider, model: reply.model, used: opts.used, masked: redactor.counts, regionNote: settings.regionNote } };
  } catch (err) {
    await save({ status: 'failed', error: reason(err) });
    throw err;
  }
}

/** The same, for an answer that is one JSON object. */
export async function runAiJson<T>(actor: Caller, opts: Source & { system: string; user: string; maxTokens?: number; files?: ModelFile[] }): Promise<{ data: T; ai: AiNote }> {
  const { text, ai } = await runAi(actor, { ...opts, json: true });
  try {
    return { data: extractJson<T>(text), ai };
  } catch (err) {
    await AiActivity.updateOne({ _id: ai.id }, { $set: { status: 'failed', error: reason(err) } });
    throw err;
  }
}

/** A conversation with tools. Everything sent is masked and every tool call comes back with the real values. */
export async function startAiChat(actor: AiActor, opts: Source & { system: string; tools: ToolSpec[]; user: string; redactor?: Redactor }): Promise<{ chat: Chat; id: string; cfg: ProviderConfig; finish: (error?: string) => Promise<void> }> {
  const ready = await assertAi(actor, opts.feature);
  const { settings, cfg } = ready;
  await aiContextFor(actor, opts.records);
  const redactor = opts.redactor ?? new Redactor(settings.extraFields);
  const inner = startChat(cfg, `${opts.system}\n\n${STAND_IN_NOTE}`, opts.tools, redactor.mask(opts.user));
  const row = await begin(actor, ready, opts);
  let turns = 0;
  const chat: Chat = {
    async next() {
      // The first turn was checked just now.
      if (turns) await assertWithinLimits(actor.orgId, settings, opts.feature);
      turns += 1;
      const turn = await inner.next();
      await Promise.all([
        count(actor, settings, opts.feature, turn.usage, turns === 1 ? 1 : 0),
        AiActivity.updateOne({ _id: row._id }, { $inc: { tokensIn: turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite, tokensOut: turn.usage.output }, $set: { model: turn.model } }),
      ]);
      return { ...turn, text: redactor.restore(turn.text), calls: turn.calls.map((c) => ({ ...c, input: redactor.restore(c.input) })) };
    },
    addResults: (results, note) => inner.addResults(results.map((r) => ({ ...r, text: redactor.mask(r.text) })), note),
    addUser: (text) => inner.addUser(redactor.mask(text)),
  };
  const finish = async (error?: string) => void (await AiActivity.updateOne({ _id: row._id }, { $set: { status: error ? 'failed' : 'done', error, masked: redactor.counts } }));
  return { chat, id: String(row._id), cfg, finish };
}

/** What the person did with a suggestion. The first answer counts. */
export async function recordOutcome(actor: Pick<AiActor, 'orgId' | 'userId'>, id: unknown, outcome: AiOutcome) {
  if (!mongoose.isValidObjectId(id)) return;
  await AiActivity.updateOne({ _id: id, taskflowOrganizationId: actor.orgId, userId: actor.userId, outcome: null }, { $set: { outcome } });
}

/** The same for work that several people may decide on, such as the triage of a ticket. The caller checks their access. */
export async function recordSharedOutcome(orgId: string, id: unknown, outcome: AiOutcome) {
  if (mongoose.isValidObjectId(id)) await AiActivity.updateOne({ _id: id, taskflowOrganizationId: orgId, outcome: null }, { $set: { outcome } });
}
