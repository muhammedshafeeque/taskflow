import mongoose, { Schema } from 'mongoose';

/** Given / When / Then, and the test case that checks it. */
export interface Criterion {
  given: string;
  when: string;
  then: string;
  test: { title: string; steps: string; expected: string };
  /** The test case in the project, once it exists. */
  testCaseId: string | null;
  /** On a change: new, changed or the same as before. */
  state: 'new' | 'changed' | 'same';
}
export interface Estimate {
  minutes: number;
  low: number;
  high: number;
  /** Finished issues it is based on, with the time logged on them. */
  examples: Array<{ id: string; key: string; title: string; projectId: string; minutes: number }>;
}
export interface PlanItem {
  _id?: unknown;
  kind: 'epic' | 'story';
  action: 'new' | 'change' | 'remove';
  title: string;
  description: string;
  issueType: string | null;
  priority: string | null;
  /** The epic: one proposed in this plan, or one that exists. */
  epicItemId: string | null;
  epicIssueId: string | null;
  criteria: Criterion[];
  /** Test cases of criteria that the new version dropped. */
  droppedTests: string[];
  /** What in the requirement this comes from, or what changed. */
  why: string;
  /** The story as it was, on a change. */
  before: { title: string; criteria: string[] } | null;
  estimate: Estimate | null;
  estimateMinutes: number | null;
  duplicates: Array<{ id: string; key: string; title: string; status: string }>;
  /** Set when the AI could not write the criteria. */
  note: string | null;
  issueId: string | null;
  issueKey: string | null;
  /** The existing issue was updated; only its test cases may still be open. */
  updated: boolean;
  status: 'proposed' | 'creating' | 'created' | 'failed';
  error: string | null;
}
export interface IPlan {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  project: mongoose.Types.ObjectId;
  requirementId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  version: number;
  baseVersion: number | null;
  status: 'running' | 'ready' | 'failed';
  error: string | null;
  aiActivityIds: mongoose.Types.ObjectId[];
  items: PlanItem[];
  questions: Array<{ _id?: unknown; text: string; sent: boolean }>;
  createdAt: Date;
  updatedAt: Date;
}

const text = { type: String, default: '' };
const maybe = { type: String, default: null };
const criterion = { given: text, when: text, then: text, testCaseId: maybe };
const sub = (shape: Record<string, unknown>) => new Schema(shape, { _id: false, id: false });

const itemSchema = new Schema({
  kind: { type: String, enum: ['epic', 'story'], required: true },
  action: { type: String, enum: ['new', 'change', 'remove'], default: 'new' },
  title: text, description: text, why: text,
  issueType: maybe, priority: maybe, epicItemId: maybe, epicIssueId: maybe, note: maybe, issueId: maybe, issueKey: maybe, error: maybe,
  criteria: { type: [sub({ ...criterion, test: { type: sub({ title: text, steps: text, expected: text }), default: () => ({}) }, state: { type: String, default: 'new' } })], default: [] },
  updated: { type: Boolean, default: false },
  droppedTests: { type: [String], default: [] },
  before: { type: sub({ title: text, criteria: [String] }), default: null },
  estimate: { type: sub({ minutes: Number, low: Number, high: Number, examples: [sub({ id: String, key: String, title: String, projectId: String, minutes: Number })] }), default: null },
  estimateMinutes: { type: Number, default: null },
  duplicates: { type: [sub({ id: String, key: String, title: String, status: String })], default: [] },
  status: { type: String, enum: ['proposed', 'creating', 'created', 'failed'], default: 'proposed' },
});

/** A backlog proposed from a signed-off requirement (AUT-113). Belongs to who asked for it; kept for 30 days. */
const planSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    requirementId: { type: Schema.Types.ObjectId, ref: 'Requirement', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    version: { type: Number, required: true },
    /** The version planned before; then only the differences are proposed. */
    baseVersion: { type: Number, default: null },
    status: { type: String, enum: ['running', 'ready', 'failed'], default: 'running' },
    error: maybe,
    aiActivityIds: { type: [Schema.Types.ObjectId], default: [] },
    items: { type: [itemSchema], default: [] },
    questions: { type: [new Schema({ text, sent: { type: Boolean, default: false } })], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
planSchema.index({ requirementId: 1, userId: 1 }, { unique: true });
planSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const RequirementPlan = mongoose.model('RequirementPlan', planSchema);

/** Which story delivers which part of a requirement, and the test case of each criterion. */
const traceSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    requirementId: { type: Schema.Types.ObjectId, ref: 'Requirement', required: true },
    issueId: { type: Schema.Types.ObjectId, ref: 'Issue', required: true },
    /** The version of the requirement it was last planned from. */
    version: { type: Number, required: true },
    criteria: { type: [sub(criterion)], default: [] },
    /** The description as written from here: when the issue differs, someone edited it. */
    writtenDescription: text,
  },
  { timestamps: true }
);
traceSchema.index({ requirementId: 1, issueId: 1 }, { unique: true });
export interface ITrace {
  project: mongoose.Types.ObjectId;
  requirementId: mongoose.Types.ObjectId;
  issueId: mongoose.Types.ObjectId;
  version: number;
  criteria: Array<Pick<Criterion, 'given' | 'when' | 'then' | 'testCaseId'>>;
  writtenDescription: string;
}
export const RequirementStory = mongoose.model<ITrace>('RequirementStory', traceSchema as unknown as Schema<ITrace>);
