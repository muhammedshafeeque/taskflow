import mongoose, { Document, Schema } from 'mongoose';
import { assertProjectWritable } from '../projects/projectArchiveGuard';

export type SprintStatus = 'planned' | 'active' | 'completed';
/** Whether the sprint goal was met, recorded when the sprint is completed (AUT-123). */
export type SprintGoalOutcome = 'met' | 'partly' | 'not_met';
export const SPRINT_GOAL_OUTCOMES: SprintGoalOutcome[] = ['met', 'partly', 'not_met'];

export interface ISprint extends Document {
  name: string;
  project: mongoose.Types.ObjectId;
  board: mongoose.Types.ObjectId;
  startDate?: Date;
  endDate?: Date;
  status: SprintStatus;
  /** What the team means to achieve in this sprint (AUT-123). */
  goal?: string;
  goalOutcome?: SprintGoalOutcome | null;
  goalNote?: string;
  createdAt: Date;
  updatedAt: Date;
}

const sprintSchema = new Schema<ISprint>(
  {
    name: { type: String, required: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    board: { type: Schema.Types.ObjectId, ref: 'Board', required: true },
    startDate: { type: Date },
    endDate: { type: Date },
    status: {
      type: String,
      enum: ['planned', 'active', 'completed'],
      default: 'planned',
    },
    goal: { type: String, trim: true, maxlength: 1000 },
    goalOutcome: { type: String, enum: [...SPRINT_GOAL_OUTCOMES, null], default: null },
    goalNote: { type: String, trim: true, maxlength: 2000 },
  },
  { timestamps: true }
);

// No new sprints in an archived project (AUT-122).
sprintSchema.pre('validate', async function refuseArchivedProject() {
  if (this.isNew && this.project) await assertProjectWritable(this.project);
});

sprintSchema.index({ project: 1, status: 1 });
sprintSchema.index({ board: 1 });

export const Sprint = mongoose.model<ISprint>('Sprint', sprintSchema);
