import mongoose, { Schema } from 'mongoose';

/**
 * Disciplinary warnings and grievances (AUT-65). Both are sensitive: who may see one is decided in cases.service.ts,
 * and every view and change is audited. They follow the employee record when it is archived (AUT-38), and are removed
 * with a record deleted by mistake rather than blocking it.
 */

type Oid = mongoose.Types.ObjectId;
const fileSchema = new Schema({ key: { type: String, required: true }, originalName: String, mimeType: String, size: Number }, { _id: false });
export type StoredFile = { key: string; originalName: string; mimeType: string; size: number };

export const WARNING_STATUSES = ['issued', 'acknowledged', 'withdrawn'] as const;
export type WarningStatus = (typeof WARNING_STATUSES)[number];

export interface IHrmsWarning {
  _id: Oid;
  taskflowOrganizationId: Oid;
  employeeId: Oid;
  /** One of the warning levels in HR settings (verbal, written, final…), kept as named then. */
  level: string;
  incidentDate: Date;
  incident: string;
  /** The warning letter: text, and/or a signed copy. */
  letter?: string;
  letterFile?: StoredFile | null;
  status: WarningStatus;
  issuedBy: Oid;
  issuedAt: Date;
  /** The employee's acknowledgement, with their side of it if they want to add one. */
  acknowledgedAt?: Date | null;
  employeeComment?: string;
  withdrawnAt?: Date | null;
  withdrawnBy?: Oid | null;
  withdrawnReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const warningSchema = new Schema<IHrmsWarning>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    level: { type: String, required: true, trim: true },
    incidentDate: { type: Date, required: true },
    incident: { type: String, required: true },
    letter: { type: String },
    letterFile: { type: fileSchema, default: null },
    status: { type: String, enum: WARNING_STATUSES, default: 'issued' },
    issuedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    issuedAt: { type: Date, required: true },
    acknowledgedAt: { type: Date, default: null },
    employeeComment: { type: String },
    withdrawnAt: { type: Date, default: null },
    withdrawnBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    withdrawnReason: { type: String },
  },
  { timestamps: true }
);
export const HrmsWarning = mongoose.model<IHrmsWarning>('HrmsWarning', warningSchema);

export const GRIEVANCE_STATUSES = ['open', 'investigating', 'resolved', 'closed', 'withdrawn'] as const;
export type GrievanceStatus = (typeof GRIEVANCE_STATUSES)[number];

export interface IGrievanceNote {
  _id: Oid;
  at: Date;
  by: Oid;
  text: string;
  /** Only for those handling it (HR, the investigator); the person who raised it does not see it. */
  internal: boolean;
}

export interface IHrmsGrievance {
  _id: Oid;
  taskflowOrganizationId: Oid;
  /** The employee who raised it. */
  employeeId: Oid;
  raisedByUserId: Oid;
  subject: string;
  details: string;
  category?: string;
  /** HR only: not shown to the raiser's manager. */
  confidential: boolean;
  /** People it is about. They never see it, even if they handle grievances. */
  aboutEmployeeIds: Oid[];
  status: GrievanceStatus;
  investigatorUserId?: Oid | null;
  notes: IGrievanceNote[];
  outcome?: string;
  closedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const grievanceSchema = new Schema<IHrmsGrievance>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    raisedByUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    subject: { type: String, required: true, trim: true },
    details: { type: String, required: true },
    category: { type: String, trim: true },
    confidential: { type: Boolean, default: false },
    aboutEmployeeIds: { type: [{ type: Schema.Types.ObjectId, ref: 'HrmsEmployee' }], default: [] },
    status: { type: String, enum: GRIEVANCE_STATUSES, default: 'open', index: true },
    investigatorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    notes: {
      type: [new Schema({ at: Date, by: { type: Schema.Types.ObjectId, ref: 'User' }, text: String, internal: Boolean })],
      default: [],
    },
    outcome: { type: String },
    closedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
export const HrmsGrievance = mongoose.model<IHrmsGrievance>('HrmsGrievance', grievanceSchema);
