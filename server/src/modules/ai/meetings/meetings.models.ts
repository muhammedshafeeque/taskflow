import mongoose, { Schema } from 'mongoose';

export const ITEM_KINDS = ['issue', 'follow_up', 'decision', 'risk', 'doc', 'recap'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export type Confidence = 'high' | 'medium' | 'low';
export interface Duplicate { id: string; key?: string; title: string; status: string; score: number }

/** One thing the notes ask for. Nothing exists in Atrium until the person ticks it. */
export interface MeetingItem {
  _id?: unknown;
  kind: ItemKind;
  title: string;
  detail: string;
  /** The words in the notes it came from. */
  quote: string;
  confidence: Confidence;
  /** Who the notes name, and who that is here. */
  personText: string;
  personId: string | null;
  /** People the name could mean, when it is not clear. */
  personChoices: Array<{ id: string; name: string }>;
  dueDate: string | null;
  projectId: string | null;
  issueType: string | null;
  priority: string | null;
  sprintId: string | null;
  recordType: 'deal' | 'account' | null;
  recordId: string | null;
  recordTitle: string | null;
  probability: number | null;
  impact: number | null;
  spaceId: string | null;
  duplicates: Duplicate[];
  status: 'proposed' | 'creating' | 'created' | 'failed';
  error: string | null;
  result: { id: string; label: string; link: string } | null;
}
export interface IMeeting {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  title: string;
  date: string;
  kind: 'internal' | 'client' | 'one_to_one';
  context: { type: string; id: string; title: string; link: string } | null;
  attendees: string[];
  /** The AI call it came from, in the activity log. */
  aiActivityId?: mongoose.Types.ObjectId | null;
  items: MeetingItem[];
  /** The doc page as last written from here: when it differs, someone edited it. */
  pageContent?: string;
  createdAt: Date;
  updatedAt: Date;
}

const text = { type: String, default: '' };
const maybe = { type: String, default: null };
const itemSchema = new Schema({
  kind: { type: String, enum: ITEM_KINDS, required: true },
  title: text, detail: text, quote: text, personText: text,
  confidence: { type: String, enum: ['high', 'medium', 'low'], default: 'medium' },
  personId: maybe,
  personChoices: { type: [{ _id: false, id: String, name: String }], default: [] },
  dueDate: maybe, projectId: maybe, issueType: maybe, priority: maybe, sprintId: maybe,
  recordType: maybe, recordId: maybe, recordTitle: maybe, spaceId: maybe, error: maybe,
  probability: { type: Number, default: null },
  impact: { type: Number, default: null },
  duplicates: { type: [{ _id: false, id: String, key: String, title: String, status: String, score: Number }], default: [] },
  status: { type: String, enum: ['proposed', 'creating', 'created', 'failed'], default: 'proposed' },
  result: { type: new Schema({ id: String, label: String, link: String }, { _id: false, id: false }), default: null },
});

/**
 * Meeting notes turned into proposals (AUT-108). Private to the person who pasted them. The notes themselves are
 * not kept, only what was proposed, and that for 30 days.
 */
const meetingSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, required: true },
    date: { type: String, required: true },
    aiActivityId: { type: Schema.Types.ObjectId, default: null },
    kind: { type: String, enum: ['internal', 'client', 'one_to_one'], default: 'internal' },
    context: { type: new Schema({ type: { type: String }, id: String, title: String, link: String }, { _id: false, id: false }), default: null },
    attendees: { type: [String], default: [] },
    items: { type: [itemSchema], default: [] },
    pageContent: { type: String },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
meetingSchema.index({ taskflowOrganizationId: 1, userId: 1, createdAt: -1 });
meetingSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const MeetingNotes = mongoose.model('MeetingNotes', meetingSchema);
