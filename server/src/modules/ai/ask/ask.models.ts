import mongoose, { Schema } from 'mongoose';

/** "Ask Atrium" for one workspace (AUT-104). Off until an admin turns it on: answers send workspace data to the AI provider. */
const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    enabled: { type: Boolean, default: false },
    /** US dollars per calendar month (UTC) for the whole workspace. */
    monthlyLimitUsd: { type: Number, default: 50, min: 0 },
    /** US dollars per million tokens; empty = the known price of the model. */
    inputPrice: { type: Number, default: null, min: 0 },
    outputPrice: { type: Number, default: null, min: 0 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const AskSettings = mongoose.model('AskSettings', settingsSchema);

/** What each person's questions cost in a month. Kept apart from the questions, so deleting history does not free up the limit. */
const usageSchema = new Schema({
  taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  month: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  questions: { type: Number, default: 0 },
  costUsd: { type: Number, default: 0 },
});
usageSchema.index({ taskflowOrganizationId: 1, month: 1, userId: 1 }, { unique: true });
export const AskUsage = mongoose.model('AskUsage', usageSchema);

const questionSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    question: { type: String, required: true },
    /** The question this one follows up on, given to the AI as background. */
    followUpTo: { type: Schema.Types.ObjectId, ref: 'AskQuestion' },
    status: { type: String, enum: ['running', 'done', 'failed'], default: 'running' },
    error: { type: String },
    /** The AI call it was answered with, in the activity log. */
    aiActivityId: { type: Schema.Types.ObjectId, default: null },
    /** What it looked at, shown while it works. */
    steps: { type: [String], default: [] },
    answer: { type: Schema.Types.Mixed, default: null },
    /** Changes it suggests. Nothing happens until the person confirms one. */
    actions: {
      type: [
        new Schema(
          {
            tool: { type: String, required: true },
            title: { type: String, required: true },
            input: { type: Schema.Types.Mixed, default: {} },
            status: { type: String, enum: ['pending', 'running', 'done', 'failed', 'dismissed'], default: 'pending' },
            result: { type: String },
          },
          { _id: true }
        ),
      ],
      default: [],
    },
    /** What the person could do when it was answered: an answer is hidden again once they lose any of it. */
    permissions: { type: [String], default: [], select: false },
    /** A saved view: the question is kept under this name and can be asked again for current numbers. */
    savedAs: { type: String, trim: true },
    answeredAt: { type: Date },
    costUsd: { type: Number, default: 0 },
    /** History is removed after a while; saved views stay. */
    expiresAt: { type: Date },
  },
  { timestamps: true }
);
questionSchema.index({ taskflowOrganizationId: 1, userId: 1, createdAt: -1 });
questionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const AskQuestion = mongoose.model('AskQuestion', questionSchema);
