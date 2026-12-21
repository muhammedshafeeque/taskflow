/**
 * Release notes (AUT-118): three drafts of one version's release to one environment, for customers, support and the
 * team. The items behind them are kept as they were when drafted, so the portal can show each customer what was fixed
 * for them, and so publishing notifies the right people.
 */
import mongoose, { Schema } from 'mongoose';

export type NoteTicket = {
  id: string;
  subject: string;
  customerOrgId: string | null;
  /** false: an internal ticket. Never named to customers, and its reporter is not told. */
  customerVisible: boolean;
  reportedAt: string;
  requesterName: string | null;
};
export type NoteRequirement = { id: string; key: string; title: string; signedOffBy: string | null };
export type NoteItem = {
  issueId: string;
  key: string;
  title: string;
  type: string;
  status: string;
  labels: string[];
  /** A fix (bug or defect, or raised from a ticket) rather than something new. */
  fix: boolean;
  /** Carries an internal label: kept out of customer notes. */
  internal: boolean;
  tickets: NoteTicket[];
  requirements: NoteRequirement[];
};

export interface IReleaseNote {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  project: mongoose.Types.ObjectId;
  versionId: string;
  /** null: drafted before release, for no environment yet. */
  environmentId: string | null;
  versionName: string;
  environmentName: string | null;
  status: 'draft' | 'published';
  customer: string;
  support: string;
  internal: string;
  internalLabels: string[];
  items: NoteItem[];
  aiActivityIds: mongoose.Types.ObjectId[];
  draftedBy: mongoose.Types.ObjectId | null;
  draftedAt: Date;
  publishedAt: Date | null;
  publishedBy: mongoose.Types.ObjectId | null;
  /** Reporters of fixed tickets told, once. */
  notifiedAt: Date | null;
  notified: number;
}

const schema = new Schema<IReleaseNote>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    versionId: { type: String, required: true },
    environmentId: { type: String, default: null },
    versionName: { type: String, required: true },
    environmentName: { type: String, default: null },
    status: { type: String, enum: ['draft', 'published'], default: 'draft' },
    customer: { type: String, default: '' },
    support: { type: String, default: '' },
    internal: { type: String, default: '' },
    internalLabels: { type: [String], default: ['internal'] },
    items: { type: Schema.Types.Mixed, default: [] },
    aiActivityIds: { type: [Schema.Types.ObjectId], default: [] },
    draftedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    draftedAt: { type: Date, required: true },
    publishedAt: { type: Date, default: null },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    notifiedAt: { type: Date, default: null },
    notified: { type: Number, default: 0 },
  },
  { timestamps: true }
);
schema.index({ project: 1, versionId: 1, environmentId: 1 }, { unique: true });
schema.index({ project: 1, status: 1, publishedAt: -1 });

export const ReleaseNote = mongoose.model<IReleaseNote>('ReleaseNote', schema);
