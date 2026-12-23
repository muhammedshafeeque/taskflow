import mongoose, { Document, Schema } from 'mongoose';
import { assertProjectWritable } from '../projects/projectArchiveGuard';

export type IssueType = 'Bug' | 'Story' | 'Task' | 'Epic'; // legacy / default
export type IssuePriority = string; // project-configured (e.g. Lowest, Low, Medium, High, Highest)
export type IssueStatus = 'Todo' | 'In Progress' | 'Done' | 'Backlog'; // legacy / default

export interface IChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface IIssue extends Document {
  title: string;
  description: string;
  type: string; // project-specific issue type name
  priority: IssuePriority;
  status: string; // project-specific status name
  assignee?: mongoose.Types.ObjectId;
  reporter: mongoose.Types.ObjectId;
  project: mongoose.Types.ObjectId;
  key?: string;
  /** Keys the issue had before it was moved to another project (AUT-125); old links and lookups still find it. */
  previousKeys?: Array<{ key: string; project: mongoose.Types.ObjectId }>;
  sprint?: mongoose.Types.ObjectId;
  boardColumn: string;
  labels: string[];
  dueDate?: Date;
  startDate?: Date;
  baselineStartDate?: Date;
  baselineDueDate?: Date;
  storyPoints?: number;
  timeEstimateMinutes?: number;
  /** The recurring series that made this issue (AUT-129). */
  recurrence?: mongoose.Types.ObjectId | null;
  /** Work left, in minutes (AUT-127). Unset = original estimate minus time logged. */
  remainingEstimateMinutes?: number | null;
  checklist: IChecklistItem[];
  customFieldValues: Record<string, unknown>;
  fixVersion?: string[];     // project version ids targeted for fix
  affectsVersions?: string[]; // project version ids this issue affects
  parent?: mongoose.Types.ObjectId;
  milestone?: mongoose.Types.ObjectId;
  linkedServiceTicketId?: mongoose.Types.ObjectId;
  customerRequestId?: mongoose.Types.ObjectId;
  /** Legacy backlog-only order; replaced by `rank` (AUT-75) and kept only for old data. */
  backlogOrder?: number;
  /**
   * The issue's place in its project's priority order (AUT-75): lower ranks first. One order is shared by the
   * issue list, the boards and the backlog. New issues go to the bottom; see issueRank.ts for moves.
   */
  rank?: number;
  /** Commits and pull requests that mention this issue's key (from the GitHub webhook). */
  devLinks?: Array<{
    kind: 'commit' | 'pr';
    ref: string;
    url: string;
    title: string;
    author?: string;
    state?: 'open' | 'closed' | 'merged';
    at: Date;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

const issueSchema = new Schema<IIssue>(
  {
    title: { type: String, required: true },
    description: { type: String, default: '' },
    type: { type: String, default: 'Task' },
    priority: { type: String, default: 'Medium' },
    status: { type: String, default: 'Backlog' },
    assignee: { type: Schema.Types.ObjectId, ref: 'User' },
    reporter: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    key: { type: String },
    previousKeys: {
      type: [new Schema({ key: { type: String, required: true }, project: { type: Schema.Types.ObjectId, ref: 'Project', required: true } }, { _id: false })],
      default: undefined,
    },
    sprint: { type: Schema.Types.ObjectId, ref: 'Sprint' },
    boardColumn: { type: String, default: 'Backlog' },
    labels: { type: [String], default: [] },
    dueDate: { type: Date },
    startDate: { type: Date },
    baselineStartDate: { type: Date },
    baselineDueDate: { type: Date },
    storyPoints: { type: Number },
    timeEstimateMinutes: { type: Number },
    remainingEstimateMinutes: { type: Number, default: undefined, min: 0 },
    recurrence: { type: Schema.Types.ObjectId, ref: 'RecurringIssue', default: undefined, index: { sparse: true } },
    checklist: {
      type: [{
        id: String,
        text: String,
        done: { type: Boolean, default: false },
      }],
      default: [],
    },
    customFieldValues: { type: Schema.Types.Mixed, default: {} },
    fixVersion: { type: [String], default: undefined },
    affectsVersions: { type: [String], default: undefined },
    parent: { type: Schema.Types.ObjectId, ref: 'Issue' },
    milestone: { type: Schema.Types.ObjectId, ref: 'Milestone' },
    linkedServiceTicketId: { type: Schema.Types.ObjectId, ref: 'ServiceTicket' },
    customerRequestId: { type: Schema.Types.ObjectId, ref: 'CustomerRequest' },
    backlogOrder: { type: Number },
    rank: { type: Number },
    devLinks: { type: [Schema.Types.Mixed], default: undefined },
  },
  { timestamps: true }
);

issueSchema.index({ project: 1, status: 1 });
issueSchema.index({ project: 1, assignee: 1 });
issueSchema.index({ project: 1, sprint: 1 });
issueSchema.index({ project: 1, type: 1 });
issueSchema.index({ project: 1, priority: 1 });
issueSchema.index({ parent: 1 });
issueSchema.index({ project: 1, sprint: 1, backlogOrder: 1 });
issueSchema.index({ project: 1, rank: 1, _id: 1 });

/** Gap between neighbouring ranks when issues are added or renumbered (AUT-75). */
export const ISSUE_RANK_STEP = 1024;

// No new issues in an archived project (AUT-122), whichever path creates them.
issueSchema.pre('validate', async function refuseArchivedProject() {
  if (this.isNew && this.project) await assertProjectWritable(this.project);
});

// Every create path (form, API, Claude, imports, customer requests…) puts a new issue at the bottom of its project.
issueSchema.pre('validate', async function setInitialRank() {
  if (!this.isNew || this.rank != null || !this.project) return;
  const last = await (this.constructor as mongoose.Model<IIssue>)
    .findOne({ project: this.project, rank: { $ne: null } })
    .sort({ rank: -1 })
    .select('rank')
    .lean();
  this.rank = (typeof last?.rank === 'number' ? last.rank : 0) + ISSUE_RANK_STEP;
});
// Unique within a project only (AUT-66): project keys repeat across workspaces, so "PC-18" can exist twice.
issueSchema.index({ project: 1, key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
issueSchema.index({ key: 1 });
issueSchema.index({ 'previousKeys.project': 1, 'previousKeys.key': 1 }, { sparse: true });
issueSchema.index({ project: 1, 'customFieldValues.adoWorkItemId': 1 }, { sparse: true });

// Due-date reminders scan by assignee + due date.
issueSchema.index({ assignee: 1, dueDate: 1 });

export const Issue = mongoose.model<IIssue>('Issue', issueSchema);
