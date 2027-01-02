/**
 * Workspace default Quick Access pins (AUT-394): a short list a workspace admin sets, copied once into each new
 * member's own pins. Kept apart from the workspace record, which every member may read, so only admins see it.
 */
import mongoose, { Schema } from 'mongoose';
import { PIN_TYPES, type PinType } from './pinTypes';
import { BOOKMARK_LABEL_MAX } from './bookmark.model';

export const DEFAULT_PIN_LIMIT = 10;

export interface IDefaultPin {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  kind: 'record' | 'screen';
  recordType?: PinType;
  recordId?: mongoose.Types.ObjectId;
  path?: string;
  moduleId?: string | null;
  label?: string;
  position: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IDefaultPin>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    kind: { type: String, enum: ['record', 'screen'], required: true },
    recordType: { type: String, enum: PIN_TYPES as unknown as string[] },
    recordId: { type: Schema.Types.ObjectId },
    path: { type: String, maxlength: 500 },
    moduleId: { type: String, default: null },
    label: { type: String, maxlength: BOOKMARK_LABEL_MAX, trim: true },
    position: { type: Number, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

schema.index({ taskflowOrganizationId: 1, position: 1 });

export const DefaultPin = mongoose.model<IDefaultPin>('DefaultPin', schema);
