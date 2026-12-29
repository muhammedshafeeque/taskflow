import mongoose, { Document, Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';
import { phoneFieldsPlugin } from '../../core/phoneFields.plugin';

export type EmploymentStatus = 'active' | 'on_leave' | 'terminated' | 'probation';
/** A key of the workspace's employment types (AUT-246); full_time, part_time, contract and intern by default. */
export type EmploymentType = string;

export interface IHrmsEmployee extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  archivedAt?: Date | null;
  archivedBy?: mongoose.Types.ObjectId;
  accountRequest?: { roleId?: mongoose.Types.ObjectId; requestedBy?: mongoose.Types.ObjectId; requestedAt: Date; status: 'pending' | 'done' | 'cancelled'; doneAt?: Date };
  employeeCode: string;
  name: string;
  email?: string;
  phone?: string;
  /** International form of the phone (AUT-261). */
  phoneE164?: string;
  department?: string;
  designation?: string;
  managerId?: mongoose.Types.ObjectId;
  /** Seniority, from the list in HR settings (Intern, Junior, Senior, Lead…); access rules can use it. */
  level?: string | null;
  /** Someone who guides them; recorded only, gives no rights. */
  mentorId?: mongoose.Types.ObjectId | null;
  employmentType: EmploymentType;
  status: EmploymentStatus;
  joinedDate: Date;
  exitDate?: Date;
  /** Why they left, when it was recorded (for example a probation that was not confirmed). */
  exitReason?: string;
  /** Notice period in days from their employment terms (AUT-181); empty: the workspace default. */
  noticePeriodDays?: number | null;
  diversity?: { gender?: string };
  /** Last day of probation (AUT-61), a calendar day at UTC midnight; kept after confirmation as a record. */
  probationEndDate?: Date | null;
  /** Each extension: the end date it moved from and to, why, and who decided. */
  probationExtensions?: Array<{ from?: Date | null; to: Date; reason: string; by?: mongoose.Types.ObjectId; at: Date }>;
  /** When the leaver's sign-in was closed; unset while they work here. */
  accessClosedAt?: Date | null;
  location?: string;
  annualCtc?: number;
  /** Optional explicit cost per hour; otherwise derived from CTC. */
  hourlyCostRate?: number;
  currency: string;
    leaveBalanceDays: number;
  /** Digits-only WhatsApp phone for PA bot HR matching */
  whatsappPhone?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const hrmsEmployeeSchema = new Schema<IHrmsEmployee>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Kept for its history instead of deleted; hidden from lists until restored (AUT-38). */
    archivedAt: { type: Date, default: null, index: true },
    archivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Hiring asked for a sign-in account that the hirer could not create (AUT-35). */
    accountRequest: {
      type: new Schema(
        {
          roleId: { type: Schema.Types.ObjectId, ref: 'Role' },
          requestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          requestedAt: { type: Date, required: true },
          status: { type: String, enum: ['pending', 'done', 'cancelled'], default: 'pending' },
          doneAt: Date,
        },
        { _id: false }
      ),
      default: undefined,
    },
    employeeCode: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true },
    phone: { type: String },
    whatsappPhone: { type: String, trim: true, index: true },
    department: { type: String, index: true },
    designation: { type: String },
    managerId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee' },
    level: { type: String, trim: true, default: null },
    mentorId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', default: null },
    employmentType: { type: String, default: 'full_time' },
    status: { type: String, enum: ['active', 'on_leave', 'terminated', 'probation'], default: 'active', index: true },
    joinedDate: { type: Date, required: true },
    exitDate: { type: Date },
    exitReason: { type: String },
    noticePeriodDays: { type: Number, default: null, min: 0, max: 365 },
    probationEndDate: { type: Date, default: null },
    probationExtensions: {
      type: [new Schema({ from: Date, to: { type: Date, required: true }, reason: { type: String, required: true }, by: { type: Schema.Types.ObjectId, ref: 'User' }, at: { type: Date, required: true } }, { _id: false })],
      default: [],
    },
    accessClosedAt: { type: Date, default: null },
    location: { type: String },
    annualCtc: { type: Number, default: 0 },
    hourlyCostRate: { type: Number },
    currency: { type: String, required: true },
    leaveBalanceDays: { type: Number, default: 20 },
    /** Optional diversity answers (AUT-188), only ever shown as totals for groups of at least the workspace minimum. */
    diversity: { type: new Schema({ gender: { type: String, trim: true } }, { _id: false }), default: undefined, select: false },
    notes: { type: String },
  },
  { timestamps: true }
);

hrmsEmployeeSchema.index({ taskflowOrganizationId: 1, employeeCode: 1 }, { unique: true });

hrmsEmployeeSchema.plugin(baseCurrencyDefault);
hrmsEmployeeSchema.plugin(phoneFieldsPlugin, { fields: [{ path: 'phone', e164: 'phoneE164' }] });
export const HrmsEmployee = mongoose.model<IHrmsEmployee>('HrmsEmployee', hrmsEmployeeSchema);
