import mongoose, { Schema } from 'mongoose';

/** What was decided on a project, when and by whom (AUT-108). Shown next to the risk register, with the same rights. */
const decisionSchema = new Schema(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: true, trim: true },
    detail: { type: String },
    /** YYYY-MM-DD */
    decidedOn: { type: String, required: true },
    /** Who decided it, as text: customers have no user here. */
    decidedBy: { type: String },
    /** Where it was decided, e.g. the meeting. */
    source: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const ProjectDecision = mongoose.model('ProjectDecision', decisionSchema);
