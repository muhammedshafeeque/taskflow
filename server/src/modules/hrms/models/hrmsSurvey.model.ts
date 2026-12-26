import mongoose, { Schema } from 'mongoose';

/** AUT-190: engagement and pulse surveys. Answers are stored with no person on them. */
export const QUESTION_KINDS = ['rating', 'enps', 'single', 'multi', 'text'] as const;
export const SURVEY_KINDS = ['pulse', 'onboarding_30', 'onboarding_60', 'onboarding_90', 'training'] as const;

const questionSchema = new Schema(
  {
    key: { type: String, required: true },
    kind: { type: String, enum: QUESTION_KINDS, required: true },
    text: { type: String, required: true, maxlength: 500 },
    options: { type: [String], default: [] },
    required: { type: Boolean, default: true },
  },
  { _id: false }
);

const surveySchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, maxlength: 2000 },
    kind: { type: String, enum: SURVEY_KINDS, default: 'pulse' },
    questions: { type: [questionSchema], default: [] },
    /** Who is asked: everyone, or people in these departments, teams or levels. */
    audience: {
      type: new Schema({ everyone: { type: Boolean, default: true }, departments: [String], teamIds: [{ type: Schema.Types.ObjectId, ref: 'ResourceTeam' }], levels: [String] }, { _id: false }),
      default: () => ({ everyone: true }),
    },
    /** once: one round; monthly: a round each month. Event surveys (onboarding, training) gather a round a month. */
    schedule: {
      type: new Schema({ repeat: { type: String, enum: ['once', 'monthly'], default: 'once' }, dayOfMonth: { type: Number, min: 1, max: 28, default: 1 }, openDays: { type: Number, min: 1, max: 60, default: 7 } }, { _id: false }),
      default: () => ({ repeat: 'once' }),
    },
    /** For a training survey: which training it follows. */
    trainingId: { type: Schema.Types.ObjectId, ref: 'HrmsTraining' },
    status: { type: String, enum: ['draft', 'active', 'closed'], default: 'draft', index: true },
    /** What each team agreed to do about the results. */
    actions: {
      type: [new Schema({ group: String, text: { type: String, required: true }, ownerUserId: { type: Schema.Types.ObjectId, ref: 'User' }, dueDate: Date, done: { type: Boolean, default: false }, addedBy: { type: Schema.Types.ObjectId, ref: 'User' } })],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsSurvey = mongoose.model('HrmsSurvey', surveySchema);

/**
 * One round of a survey: who was asked and who has answered. `answered` is kept sorted by id, not in the order
 * people answered, so it can't be lined up with the answers.
 */
const roundSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    surveyId: { type: Schema.Types.ObjectId, ref: 'HrmsSurvey', required: true, index: true },
    /** "once", "YYYY-MM" for a monthly or event round. */
    label: { type: String, required: true },
    opensAt: { type: Date, required: true },
    closesAt: { type: Date, required: true },
    invited: { type: [{ type: Schema.Types.ObjectId, ref: 'HrmsEmployee' }], default: [] },
    answered: { type: [{ type: Schema.Types.ObjectId, ref: 'HrmsEmployee' }], default: [] },
    reminded: { type: Boolean, default: false },
  },
  { timestamps: false }
);
roundSchema.index({ surveyId: 1, label: 1 }, { unique: true });
export const HrmsSurveyRound = mongoose.model('HrmsSurveyRound', roundSchema);

/**
 * One person's answers, with no person: no user, no employee, no time beyond the round. Only the group keys used to
 * show results (department, teams, level) are kept, and results show only for groups at the minimum size or more.
 */
const responseSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    surveyId: { type: Schema.Types.ObjectId, ref: 'HrmsSurvey', required: true, index: true },
    roundId: { type: Schema.Types.ObjectId, ref: 'HrmsSurveyRound', required: true, index: true },
    department: String,
    teams: { type: [String], default: [] },
    level: String,
    answers: { type: [new Schema({ key: String, value: Schema.Types.Mixed }, { _id: false })], default: [] },
  },
  { timestamps: false, versionKey: false }
);
export const HrmsSurveyResponse = mongoose.model('HrmsSurveyResponse', responseSchema);
