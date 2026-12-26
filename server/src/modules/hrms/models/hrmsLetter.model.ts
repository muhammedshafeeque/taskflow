import mongoose, { Schema } from 'mongoose';
import { LETTER_KINDS, type LetterKind } from '../letters';

/** A letter template HR keeps (AUT-185): text with {{fields}}, whether people can ask for it in Me, and auto-issue. */
export interface IHrmsLetterTemplate {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  kind: LetterKind;
  name: string;
  body: string;
  requestable: boolean;
  autoOn: 'exit' | 'promotion' | null;
  archivedAt?: Date | null;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const templateSchema = new Schema<IHrmsLetterTemplate>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    kind: { type: String, enum: LETTER_KINDS, required: true },
    name: { type: String, required: true, trim: true },
    body: { type: String, required: true },
    requestable: { type: Boolean, default: false },
    autoOn: { type: String, enum: ['exit', 'promotion', null], default: null },
    archivedAt: { type: Date, default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsLetterTemplate = mongoose.model<IHrmsLetterTemplate>('HrmsLetterTemplate', templateSchema);

/** Who signs letters, and an optional stamp or signature picture (JPEG, kept small). */
export interface IHrmsLetterSettings {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  signatoryName: string;
  signatoryTitle: string;
  typedSignature: boolean;
  stamp?: Buffer | null;
  updatedBy?: mongoose.Types.ObjectId;
}
const settingsSchema = new Schema<IHrmsLetterSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    signatoryName: { type: String, default: '', trim: true },
    signatoryTitle: { type: String, default: '', trim: true },
    typedSignature: { type: Boolean, default: true },
    stamp: { type: Buffer, default: null, select: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsLetterSettings = mongoose.model<IHrmsLetterSettings>('HrmsLetterSettings', settingsSchema);

export type LetterStatus = 'requested' | 'issued' | 'rejected' | 'cancelled' | 'revoked';

/** One letter: asked for in Me or issued by HR or automatically. Once issued its text is fixed and it has a code. */
export interface IHrmsLetter {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  kind: LetterKind;
  title: string;
  purpose?: string;
  status: LetterStatus;
  templateId?: mongoose.Types.ObjectId | null;
  number?: string;
  body?: string;
  signatoryName?: string;
  signatoryTitle?: string;
  verificationCode?: string;
  documentId?: mongoose.Types.ObjectId | null;
  file?: { key: string; size: number } | null;
  auto?: 'exit' | 'promotion' | null;
  sourceId?: mongoose.Types.ObjectId | null;
  requestedBy?: mongoose.Types.ObjectId | null;
  issuedBy?: mongoose.Types.ObjectId | null;
  issuedAt?: Date | null;
  decisionNote?: string;
  revokedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
const letterSchema = new Schema<IHrmsLetter>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    kind: { type: String, enum: LETTER_KINDS, required: true },
    title: { type: String, required: true },
    purpose: String,
    status: { type: String, enum: ['requested', 'issued', 'rejected', 'cancelled', 'revoked'], required: true, index: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'HrmsLetterTemplate', default: null },
    number: String,
    body: String,
    signatoryName: String,
    signatoryTitle: String,
    verificationCode: { type: String, index: { unique: true, sparse: true } },
    documentId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployeeDocument', default: null },
    file: { type: new Schema({ key: { type: String, required: true }, size: Number }, { _id: false }), default: null },
    auto: { type: String, enum: ['exit', 'promotion', null], default: null },
    sourceId: { type: Schema.Types.ObjectId, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    issuedAt: { type: Date, default: null },
    decisionNote: String,
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
letterSchema.index({ taskflowOrganizationId: 1, employeeId: 1, auto: 1, sourceId: 1 });
export const HrmsLetter = mongoose.model<IHrmsLetter>('HrmsLetter', letterSchema);
