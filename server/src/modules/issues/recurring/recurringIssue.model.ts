import mongoose, { Document, Schema } from 'mongoose';
import type { RecurrenceRule } from './recurrenceSchedule';

/** A series that creates an issue on a schedule (AUT-129). */
export type RecurringStatus = 'active' | 'paused' | 'stopped' | 'ended';

export interface IRecurringIssue extends Document {
  project: mongoose.Types.ObjectId;
  /** What each new issue gets. The title may contain {date} (the day it is due to be made, YYYY-MM-DD). */
  fields: {
    title: string;
    description?: string;
    type?: string;
    priority?: string;
    assignee?: string | null;
    labels?: string[];
    checklist?: string[];
    storyPoints?: number | null;
    timeEstimateMinutes?: number | null;
    customFieldValues?: Record<string, unknown>;
    parent?: string | null;
    template?: string | null;
  };
  /** Days after the issue is made that it is due; null = no due date. */
  dueOffsetDays: number | null;
  rule: RecurrenceRule;
  /** First day it may run (YYYY-MM-DD in the rule's time zone, stored as UTC midnight). */
  startDay: Date;
  /** Last day it may run, same form; null = no end. */
  endDay: Date | null;
  status: RecurringStatus;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  createdCount: number;
  createdBy: mongoose.Types.ObjectId;
  history: Array<{ at: Date; by: mongoose.Types.ObjectId | null; action: string; note?: string; issueKey?: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const recurringIssueSchema = new Schema<IRecurringIssue>(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    fields: { type: Schema.Types.Mixed, required: true },
    dueOffsetDays: { type: Number, default: null },
    rule: { type: Schema.Types.Mixed, required: true },
    startDay: { type: Date, required: true },
    endDay: { type: Date, default: null },
    status: { type: String, enum: ['active', 'paused', 'stopped', 'ended'], default: 'active', index: true },
    nextRunAt: { type: Date, default: null, index: true },
    lastRunAt: { type: Date, default: null },
    createdCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    history: {
      type: [new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User', default: null }, action: String, note: String, issueKey: String }, { _id: false })],
      default: [],
    },
  },
  { timestamps: true }
);

export const RecurringIssue = mongoose.model<IRecurringIssue>('RecurringIssue', recurringIssueSchema);
