import mongoose, { Schema } from 'mongoose';
import { phoneFieldsPlugin } from '../../core/phoneFields.plugin';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

// ── Onboarding / offboarding ─────────────────────────────────────────────

/**
 * Reusable checklist. `assignTo` decides who owns each task when it's applied:
 * 'employee' (the person themselves), 'manager', 'hr' (the person who started it),
 * or a specific user id.
 */
const templateTaskSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String },
    assignTo: { type: String, default: 'hr' },
    dueOffsetDays: { type: Number, default: 0 },
    /** Offboarding: can be ticked only once the person has no company assets left (AUT-100). */
    needsAssetsReturned: { type: Boolean },
  },
  { _id: false }
);

const checklistTemplateSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: ['onboarding', 'offboarding'], required: true },
    tasks: { type: [templateTaskSchema], default: [] },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
export const HrmsChecklistTemplate = mongoose.model('HrmsChecklistTemplate', checklistTemplateSchema);

const checklistTaskSchema = new Schema({
  title: { type: String, required: true },
  description: { type: String },
  assigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
  /** The employee's own task: it follows the account linked to them, which may come later (AUT-89). */
  forEmployee: { type: Boolean },
  /** The employee's manager's task: it follows whoever manages them now, which may be set or change later (AUT-218). */
  forManager: { type: Boolean },
  needsAssetsReturned: { type: Boolean },
  dueDate: { type: Date },
  done: { type: Boolean, default: false },
  doneAt: { type: Date },
  doneBy: { type: Schema.Types.ObjectId, ref: 'User' },
});

const checklistSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'HrmsChecklistTemplate' },
    kind: { type: String, enum: ['onboarding', 'offboarding'], required: true },
    name: { type: String, required: true },
    startDate: { type: Date, required: true },
    tasks: { type: [checklistTaskSchema], default: [] },
    status: { type: String, enum: ['open', 'completed', 'cancelled'], default: 'open', index: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsChecklist = mongoose.model('HrmsChecklist', checklistSchema);

// ── Recruitment ──────────────────────────────────────────────────────────

const jobOpeningSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    title: { type: String, required: true, trim: true },
    department: { type: String, trim: true },
    location: { type: String, trim: true },
    employmentType: { type: String, default: 'full_time' },
    description: { type: String },
    openings: { type: Number, default: 1, min: 1 },
    /** People hired into this opening so far; it closes when this reaches `openings` (AUT-37). */
    filled: { type: Number, min: 0 },
    /** Shown on the public careers page. */
    published: { type: Boolean, default: false },
    status: { type: String, enum: ['draft', 'open', 'on_hold', 'closed'], default: 'open', index: true },
    hiringManagerId: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Stage names for this opening; defaults come from HR settings. */
    stages: { type: [String], default: [] },
    salaryMin: { type: Number },
    salaryMax: { type: Number },
    currency: { type: String },
    /** Where the opening came from (AUT-41): an approved hiring request, or an unfilled resource demand. */
    hiringRequestId: { type: Schema.Types.ObjectId, ref: 'HrmsHiringRequest', index: true, sparse: true },
    demandId: { type: Schema.Types.ObjectId, ref: 'ResourceDemand', index: true, sparse: true },
    /** What CVs are compared with (AUT-115): skills a hire must have, and skills that help. */
    level: { type: String, trim: true },
    mustHaveSkills: { type: [String], default: [] },
    niceToHaveSkills: { type: [String], default: [] },
    /** Interview questions per stage, accepted by a recruiter (AUT-115). */
    interviewKits: {
      type: [
        {
          _id: false,
          stage: { type: String, required: true },
          questions: { type: [{ _id: false, skill: String, question: String, goodAnswer: String }], default: [] },
          updatedAt: { type: Date },
          updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
        },
      ],
      default: [],
    },
  },
  { timestamps: true }
);
export const HrmsJobOpening = mongoose.model('HrmsJobOpening', jobOpeningSchema);

const interviewSchema = new Schema({
  at: { type: Date, required: true },
  mode: { type: String, default: 'video' },
  interviewerIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
  rating: { type: Number, min: 1, max: 5 },
  feedback: { type: String },
  recommendation: { type: String, enum: ['strong_yes', 'yes', 'no', 'strong_no'] },
  /** The recommendation form (AUT-115), filled in by the interviewer, perhaps from an AI draft of their notes. */
  strengths: { type: [String], default: undefined },
  concerns: { type: [String], default: undefined },
  feedbackBy: { type: Schema.Types.ObjectId, ref: 'User' },
  feedbackAt: { type: Date },
  aiAssisted: { type: Boolean },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
});

const evidenceSchema = new Schema({ quote: String, from: Number, to: Number }, { _id: false });
const matchItemSchema = new Schema({ skill: String, status: { type: String, enum: ['met', 'partly', 'unclear', 'missing'] }, evidence: { type: [evidenceSchema], default: [] }, note: String }, { _id: false });

const candidateSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    jobId: { type: Schema.Types.ObjectId, ref: 'HrmsJobOpening', required: true, index: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    source: { type: String, trim: true },
    resumeUrl: { type: String },
    stage: { type: String, required: true },
    status: { type: String, enum: ['active', 'hired', 'rejected', 'withdrawn'], default: 'active', index: true },
    /** When it was rejected or withdrawn, for purging old applications (AUT-372). */
    closedAt: { type: Date, default: null },
    notes: { type: String },
    interviews: { type: [interviewSchema], default: [] },
    expectedSalary: { type: Number },
    hiredEmployeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee' },
    rejectionReason: { type: String },
    /** Applied through the public careers page. */
    coverNote: { type: String },
    /** The CV as text, for the recruiting copilot (AUT-115). Not listed with the candidate. */
    cvText: { type: String, select: false },
    /**
     * The CV file (AUT-287), from the careers page or attached by a recruiter. Its storage key never leaves the
     * server: only recruiters download it, through the candidate. `cvFileName` shows that one is attached.
     */
    cvFile: {
      type: new Schema({ key: String, name: String, mimeType: String, size: Number, at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' } }, { _id: false }),
      select: false,
      default: undefined,
    },
    cvFileName: { type: String },
    /** The latest CV match (AUT-115): an aid to sort, with evidence from the CV, never a decision. */
    aiMatch: {
      type: new Schema(
        {
          at: Date,
          by: { type: Schema.Types.ObjectId, ref: 'User' },
          summary: String,
          mustHave: { type: [matchItemSchema], default: [] },
          niceToHave: { type: [matchItemSchema], default: [] },
          aiActivityId: String,
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { timestamps: true }
);
candidateSchema.plugin(phoneFieldsPlugin, { fields: [{ path: 'phone', e164: 'phoneE164' }] });
export const HrmsCandidate = mongoose.model('HrmsCandidate', candidateSchema);

// ── Appraisals ───────────────────────────────────────────────────────────

const reviewCycleSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    status: { type: String, enum: ['draft', 'active', 'closed'], default: 'draft', index: true },
    ratingScale: { type: Number, default: 5, min: 3, max: 10 },
    /** Free-text questions both sides answer (company-defined). */
    questions: { type: [String], default: [] },
    selfReview: { type: Boolean, default: true },
  },
  { timestamps: true }
);
export const HrmsReviewCycle = mongoose.model('HrmsReviewCycle', reviewCycleSchema);

const goalSchema = new Schema({
  title: { type: String, required: true },
  weight: { type: Number, default: 1, min: 0 },
  selfScore: { type: Number },
  managerScore: { type: Number },
  comment: { type: String },
});

const reviewSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    cycleId: { type: Schema.Types.ObjectId, ref: 'HrmsReviewCycle', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    employeeUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewerId: { type: Schema.Types.ObjectId, ref: 'User' },
    goals: { type: [goalSchema], default: [] },
    selfAnswers: { type: [String], default: [] },
    managerAnswers: { type: [String], default: [] },
    finalRating: { type: Number },
    status: { type: String, enum: ['pending_self', 'pending_manager', 'completed'], default: 'pending_self', index: true },
    completedAt: { type: Date },
  },
  { timestamps: true }
);
reviewSchema.index({ cycleId: 1, employeeId: 1 }, { unique: true });
export const HrmsReview = mongoose.model('HrmsReview', reviewSchema);
