import mongoose, { Schema } from 'mongoose';

const { ObjectId } = Schema.Types;
const org = { type: ObjectId, ref: 'Organization', required: true } as const;
type Oid = mongoose.Types.ObjectId;

/** An answer a customer saw in the portal while writing a request (AUT-112). One per request form. */
export interface ISupportAnswer {
  _id: Oid;
  taskflowOrganizationId: Oid;
  customerOrgId: Oid;
  customerUserId: Oid;
  answer: string;
  sources: Array<{ type: 'article' | 'ticket'; id: string; title: string }>;
  /** shown = the customer left without saying; raised = they sent the request anyway. */
  status: 'shown' | 'solved' | 'raised';
  requestId?: Oid | null;
  activityId?: string;
  createdAt: Date;
}
const answerSchema = new Schema<ISupportAnswer>(
  {
    taskflowOrganizationId: org,
    customerOrgId: { type: ObjectId, ref: 'CustomerOrg', required: true },
    customerUserId: { type: ObjectId, ref: 'CustomerUser', required: true },
    answer: { type: String, required: true },
    sources: { type: [new Schema({ type: { type: String }, id: String, title: String }, { _id: false, id: false })], default: [] },
    status: { type: String, enum: ['shown', 'solved', 'raised'], default: 'shown' },
    requestId: { type: ObjectId, ref: 'CustomerRequest', default: null },
    activityId: { type: String },
  },
  { timestamps: true }
);
answerSchema.index({ taskflowOrganizationId: 1, createdAt: -1 });
answerSchema.index({ requestId: 1 }, { partialFilterExpression: { requestId: { $type: 'objectId' } } });
export const SupportAnswer = mongoose.model<ISupportAnswer>('SupportAnswer', answerSchema);

/** What triage can suggest, and an admin can allow it to set by itself. */
export const TRIAGE_FIELDS = ['priority', 'queue', 'project', 'level'] as const;
export type TriageField = (typeof TRIAGE_FIELDS)[number];
/** open = waits for someone; auto = set by itself; accepted / changed / dismissed = what people did with it. */
export type TriageState = 'open' | 'auto' | 'accepted' | 'changed' | 'dismissed';
export interface TriageSuggestion {
  field: TriageField;
  value: string;
  /** The value in words, for a project or level. */
  label: string;
  why: string;
  state: TriageState;
}
export const TICKET_KINDS = ['how_to', 'defect', 'change', 'other'] as const;
export const SENTIMENTS = ['calm', 'worried', 'angry'] as const;

export interface ISupportTriage {
  _id: Oid;
  taskflowOrganizationId: Oid;
  ticketId: Oid;
  status: 'running' | 'done' | 'failed';
  startedAt: Date;
  error?: string | null;
  kind: (typeof TICKET_KINDS)[number];
  sentiment: (typeof SENTIMENTS)[number];
  suggestions: TriageSuggestion[];
  duplicates: Array<{ ticketId: Oid; why: string }>;
  /** Fills the "Raise defect to project" form. */
  defect?: { title: string; description: string } | null;
  activityId?: string;
  createdAt: Date;
}
const triageSchema = new Schema<ISupportTriage>(
  {
    taskflowOrganizationId: org,
    ticketId: { type: ObjectId, ref: 'ServiceTicket', required: true, unique: true },
    status: { type: String, enum: ['running', 'done', 'failed'], required: true },
    startedAt: { type: Date, required: true },
    error: { type: String, default: null },
    kind: { type: String, enum: TICKET_KINDS, default: 'other' },
    sentiment: { type: String, enum: SENTIMENTS, default: 'calm' },
    suggestions: {
      type: [new Schema({ field: { type: String, enum: TRIAGE_FIELDS }, value: String, label: String, why: String, state: { type: String, default: 'open' } }, { _id: false })],
      default: [],
    },
    duplicates: { type: [new Schema({ ticketId: { type: ObjectId, ref: 'ServiceTicket' }, why: String }, { _id: false })], default: [] },
    defect: { type: new Schema({ title: String, description: String }, { _id: false }), default: null },
    activityId: { type: String },
  },
  { timestamps: true }
);
triageSchema.index({ taskflowOrganizationId: 1, createdAt: -1 });
export const SupportTriage = mongoose.model<ISupportTriage>('SupportTriage', triageSchema);

/** A help article written from a resolved ticket. It only becomes an article when someone publishes it. */
export interface ISupportArticleDraft {
  _id: Oid;
  taskflowOrganizationId: Oid;
  ticketId: Oid;
  /** skipped = nothing new to write down; `note` says why. */
  status: 'running' | 'waiting' | 'published' | 'dismissed' | 'skipped' | 'failed';
  startedAt: Date;
  title: string;
  category: string;
  problem: string;
  cause: string;
  steps: string[];
  /** A published article that already says much the same. */
  similarId?: Oid | null;
  note?: string | null;
  articleId?: Oid | null;
  activityId?: string;
  createdAt: Date;
}
const draftSchema = new Schema<ISupportArticleDraft>(
  {
    taskflowOrganizationId: org,
    ticketId: { type: ObjectId, ref: 'ServiceTicket', required: true, unique: true },
    status: { type: String, enum: ['running', 'waiting', 'published', 'dismissed', 'skipped', 'failed'], required: true },
    startedAt: { type: Date, required: true },
    title: { type: String, default: '' },
    category: { type: String, default: 'general' },
    problem: { type: String, default: '' },
    cause: { type: String, default: '' },
    steps: { type: [String], default: [] },
    similarId: { type: ObjectId, ref: 'KbArticle', default: null },
    note: { type: String, default: null },
    articleId: { type: ObjectId, ref: 'KbArticle', default: null },
    activityId: { type: String },
  },
  { timestamps: true }
);
draftSchema.index({ taskflowOrganizationId: 1, status: 1, createdAt: -1 });
export const SupportArticleDraft = mongoose.model<ISupportArticleDraft>('SupportArticleDraft', draftSchema);

const STALE_MS = 3 * 60_000;
/**
 * Takes the one document a ticket has, so two runs never work on it at once. False while another run is busy, or when
 * it is in a state that must be kept. A run that died is taken over after a few minutes.
 */
export async function claimRun<T>(model: mongoose.Model<T>, orgId: string, ticketId: string, keep: string[] = []): Promise<boolean> {
  const now = new Date();
  try {
    await model.updateOne(
      { ticketId, $or: [{ status: { $nin: ['running', ...keep] } }, { status: 'running', startedAt: { $lt: new Date(now.getTime() - STALE_MS) } }] } as mongoose.FilterQuery<T>,
      { $set: { status: 'running', startedAt: now, taskflowOrganizationId: orgId } } as mongoose.UpdateQuery<T>,
      { upsert: true }
    );
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}
