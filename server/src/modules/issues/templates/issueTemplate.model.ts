import mongoose, { Document, Schema } from 'mongoose';

/**
 * A named starting point for new issues in a project (AUT-129). A template marked as the default for an issue
 * type pre-fills every new issue of that type (create form, API and MCP) unless another template, or none, is chosen.
 */
export interface IIssueTemplate extends Document {
  project: mongoose.Types.ObjectId;
  name: string;
  /** Issue type name it is for; null = any type. */
  issueType: string | null;
  isDefault: boolean;
  /** Title to start with; may contain {date}, replaced with the day the issue is made (YYYY-MM-DD). */
  title?: string;
  description: string;
  checklist: string[];
  labels: string[];
  priority?: string | null;
  storyPoints?: number | null;
  timeEstimateMinutes?: number | null;
  customFieldValues: Record<string, unknown>;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const issueTemplateSchema = new Schema<IIssueTemplate>(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    name: { type: String, required: true, trim: true },
    issueType: { type: String, default: null },
    isDefault: { type: Boolean, default: false },
    title: { type: String, default: undefined },
    description: { type: String, default: '' },
    checklist: { type: [String], default: [] },
    labels: { type: [String], default: [] },
    priority: { type: String, default: null },
    storyPoints: { type: Number, default: null },
    timeEstimateMinutes: { type: Number, default: null },
    customFieldValues: { type: Schema.Types.Mixed, default: {} },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, minimize: false }
);

issueTemplateSchema.index({ project: 1, name: 1 }, { unique: true });

export const IssueTemplate = mongoose.model<IIssueTemplate>('IssueTemplate', issueTemplateSchema);
