import mongoose, { Schema } from 'mongoose';

/**
 * A document kept on an employee's record (AUT-63): ID proof, passport, visa, signed contract, certificate and so on.
 * HR uploads one (verified straight away) or requests it; the employee then sends it in from Me and HR verifies or
 * sends it back. The stored file's key never leaves the server: files are served only through routes that check
 * HR reach and the document permissions, not through the open /uploads route.
 */
export const EMPLOYEE_DOCUMENT_STATUSES = ['requested', 'submitted', 'verified'] as const;
export type EmployeeDocumentStatus = (typeof EMPLOYEE_DOCUMENT_STATUSES)[number];

export interface IHrmsEmployeeDocument {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  /** One of the document types in HR settings, kept as it was named then. */
  type: string;
  /** Optional name, e.g. "AWS certificate". Whether the type is sensitive is read from HR settings on every view. */
  title?: string;
  number?: string;
  issuedOn?: Date | null;
  /** Calendar day (UTC midnight) it stops being valid. */
  expiresOn?: Date | null;
  status: EmployeeDocumentStatus;
  file?: { key: string; originalName: string; mimeType: string; size: number } | null;
  /** Asked for by HR: why or what exactly, and by when. */
  note?: string;
  dueOn?: Date | null;
  requestedBy?: mongoose.Types.ObjectId | null;
  requestedAt?: Date | null;
  /** Who put the file in (HR or the employee), and when. */
  uploadedBy?: mongoose.Types.ObjectId | null;
  uploadedAt?: Date | null;
  verifiedBy?: mongoose.Types.ObjectId | null;
  verifiedAt?: Date | null;
  /** Why HR sent the last file back. */
  rejectedReason?: string;
  deletedAt?: Date | null;
  deletedBy?: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IHrmsEmployeeDocument>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    type: { type: String, required: true, trim: true },
    title: { type: String, trim: true },
    number: { type: String, trim: true },
    issuedOn: { type: Date, default: null },
    expiresOn: { type: Date, default: null },
    status: { type: String, enum: EMPLOYEE_DOCUMENT_STATUSES, required: true },
    file: {
      type: new Schema({ key: { type: String, required: true }, originalName: String, mimeType: String, size: Number }, { _id: false }),
      default: null,
    },
    note: { type: String },
    dueOn: { type: Date, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    requestedAt: { type: Date, default: null },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    uploadedAt: { type: Date, default: null },
    verifiedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    verifiedAt: { type: Date, default: null },
    rejectedReason: { type: String },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);
schema.index({ taskflowOrganizationId: 1, deletedAt: 1, expiresOn: 1 });
schema.index({ employeeId: 1, deletedAt: 1, createdAt: -1 });

export const HrmsEmployeeDocument = mongoose.model<IHrmsEmployeeDocument>('HrmsEmployeeDocument', schema);
