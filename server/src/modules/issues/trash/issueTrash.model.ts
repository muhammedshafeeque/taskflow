/**
 * Project trash for deleted issues (AUT-121). Deleting an issue moves it here with everything attached to it
 * (comments, work logs, links, watchers, attachments, history, stage estimates, and its subtasks when they are
 * deleted with it), stored as the raw documents. Restoring puts them back with the same ids; purging, by hand or
 * after the project's trash days, removes them for good.
 */
import mongoose, { Schema } from 'mongoose';

/** What a trashed record was. Each kind maps to the collection it is put back in. */
export const TRASH_KINDS = ['issues', 'comments', 'workLogs', 'links', 'watchers', 'attachments', 'history', 'stageEstimates'] as const;
export type TrashKind = (typeof TRASH_KINDS)[number];

export interface IIssueTrash {
  project: mongoose.Types.ObjectId;
  /** The issue that was deleted (the others are its subtasks, deleted with it). */
  issueId: mongoose.Types.ObjectId;
  key: string;
  title: string;
  issueIds: mongoose.Types.ObjectId[];
  /** Subtasks that were detached instead of deleted; reattached on restore if still parentless. */
  detachedIds: mongoose.Types.ObjectId[];
  /** How many records of each kind were moved, for the trash list. */
  counts: Partial<Record<TrashKind, number>>;
  deletedBy: mongoose.Types.ObjectId;
  deletedAt: Date;
  purgeAt: Date;
}

const schema = new Schema<IIssueTrash>(
  {
    project: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    issueId: { type: Schema.Types.ObjectId, required: true },
    key: { type: String, default: '' },
    title: { type: String, default: '' },
    issueIds: { type: [Schema.Types.ObjectId], default: [], index: true },
    detachedIds: { type: [Schema.Types.ObjectId], default: [] },
    counts: { type: Schema.Types.Mixed, default: {} },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deletedAt: { type: Date, required: true },
    purgeAt: { type: Date, required: true, index: true },
  },
  { minimize: false }
);

export const IssueTrash = mongoose.model<IIssueTrash>('IssueTrash', schema);

/** One trashed record, stored as it was, one document each so a large issue never hits the document size limit. */
export interface IIssueTrashRecord {
  trashId: mongoose.Types.ObjectId;
  kind: TrashKind;
  doc: Record<string, unknown>;
}
const recordSchema = new Schema<IIssueTrashRecord>(
  {
    trashId: { type: Schema.Types.ObjectId, ref: 'IssueTrash', required: true, index: true },
    kind: { type: String, enum: TRASH_KINDS, required: true },
    doc: { type: Schema.Types.Mixed, required: true },
  },
  { minimize: false }
);
export const IssueTrashRecord = mongoose.model<IIssueTrashRecord>('IssueTrashRecord', recordSchema);
