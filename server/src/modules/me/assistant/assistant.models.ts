/** The HR assistant in Me (AUT-116): each person's own conversation, and the questions they send to HR. */
import mongoose, { Schema } from 'mongoose';

/** Where an answer comes from: a policy at a version, or one of the person's own pages in Me. */
export type AssistantSource = { id: string; label: string; link: string | null; version?: number };

/**
 * Something the assistant prepared and the person still has to check and send. Nothing is created until they do:
 * the form opens filled in.
 */
export type AssistantDraft =
  | { id: string; kind: 'leave'; leaveTypeId: string; leaveType: string; startDate: string; endDate: string; halfDay: boolean; reason: string; days: number; warning: string | null }
  | { id: string; kind: 'expense'; category: string; description: string; amount: number | null; currency: string; expenseDate: string }
  | { id: string; kind: 'hr_question'; question: string };

/** Removes `id` from each kind of draft, keeping them apart. */
export type DraftInput = AssistantDraft extends infer D ? (D extends { id: string } ? Omit<D, 'id'> : never) : never;

export interface IAssistantTurn {
  _id?: mongoose.Types.ObjectId;
  question: string;
  answer: string;
  sources: AssistantSource[];
  drafts: AssistantDraft[];
  /** It could not answer from the person's records and policies, so it offers to ask HR. */
  unsure: boolean;
  /** What it looked at, for "How did it get this?". */
  steps: string[];
  aiActivityId: mongoose.Types.ObjectId | null;
  at: Date;
}

export interface IAssistantChat {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  turns: IAssistantTurn[];
  /** It holds the person's own pay figures: kept only for a while. */
  expiresAt: Date;
  updatedAt: Date;
}

const turnSchema = new Schema({
  question: { type: String, required: true },
  answer: { type: String, default: '' },
  sources: { type: [Schema.Types.Mixed], default: [] },
  drafts: { type: [Schema.Types.Mixed], default: [] },
  unsure: { type: Boolean, default: false },
  steps: { type: [String], default: [] },
  aiActivityId: { type: Schema.Types.ObjectId, default: null },
  at: { type: Date, default: () => new Date() },
});

const chatSchema = new Schema<IAssistantChat>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    turns: { type: [turnSchema], default: [] },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
chatSchema.index({ taskflowOrganizationId: 1, userId: 1 }, { unique: true });
chatSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const HrAssistantChat = mongoose.model<IAssistantChat>('HrAssistantChat', chatSchema);

export type HrQuestionStatus = 'open' | 'answered' | 'closed';
export interface IHrQuestion {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  question: string;
  /** Asked from the assistant, which could not answer it. */
  fromAssistant: boolean;
  status: HrQuestionStatus;
  answer: string | null;
  answeredBy: mongoose.Types.ObjectId | null;
  answeredAt: Date | null;
  createdAt: Date;
}

const questionSchema = new Schema<IHrQuestion>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    question: { type: String, required: true, maxlength: 2000 },
    fromAssistant: { type: Boolean, default: false },
    status: { type: String, enum: ['open', 'answered', 'closed'], default: 'open', index: true },
    answer: { type: String, default: null, maxlength: 5000 },
    answeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    answeredAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const HrQuestion = mongoose.model<IHrQuestion>('HrQuestion', questionSchema);
