/**
 * Quick Access pins (AUT-382/383): one user's bookmarks in one workspace. A record pin stores only the type and
 * id, so its title, status and link are always read fresh and permission-checked (AUT-384). A screen pin stores
 * an in-app path.
 */
import mongoose, { Schema } from 'mongoose';
import { RECORD_TYPES, type RecordType } from '../links/recordTypes';

export const BOOKMARK_LIMIT = 50;
export const BOOKMARK_LABEL_MAX = 80;

export interface IBookmark {
  _id: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  kind: 'record' | 'screen';
  recordType?: RecordType;
  recordId?: mongoose.Types.ObjectId;
  path?: string;
  moduleId?: string | null;
  label?: string;
  position: number;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IBookmark>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: ['record', 'screen'], required: true },
    recordType: { type: String, enum: RECORD_TYPES as unknown as string[] },
    recordId: { type: Schema.Types.ObjectId },
    path: { type: String, maxlength: 500 },
    moduleId: { type: String, default: null },
    label: { type: String, maxlength: BOOKMARK_LABEL_MAX, trim: true },
    position: { type: Number, required: true },
  },
  { timestamps: true }
);

schema.index({ user: 1, taskflowOrganizationId: 1, position: 1 });
schema.index(
  { user: 1, taskflowOrganizationId: 1, recordType: 1, recordId: 1 },
  { unique: true, partialFilterExpression: { kind: 'record' } }
);
schema.index({ user: 1, taskflowOrganizationId: 1, path: 1 }, { unique: true, partialFilterExpression: { kind: 'screen' } });

export const Bookmark = mongoose.model<IBookmark>('Bookmark', schema);
