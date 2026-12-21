import mongoose, { Schema } from 'mongoose';

/** Quote simulator settings per workspace (AUT-107). Margins are percent of the price before tax. */
export interface ICrmSimulatorSettings {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  /** At or above: on target. */
  targetMarginPercent: number;
  /** Below: too low; can require approval. */
  minimumMarginPercent: number;
  /** Hold sending and accepting a quotation below the minimum margin until someone approves it. */
  approveBelowMinimum: boolean;
  /** What an hour of an outside contractor costs; unset = the cost of contractor hours is unknown. */
  contractorHourlyCost?: number | null;
  contractorCurrency: string;
  /** How long a tentative team booking is kept. */
  reservationDays: number;
  updatedBy?: mongoose.Types.ObjectId;
  updatedAt?: Date;
}

const schema = new Schema<ICrmSimulatorSettings>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    targetMarginPercent: { type: Number, default: 30 },
    minimumMarginPercent: { type: Number, default: 15 },
    approveBelowMinimum: { type: Boolean, default: false },
    contractorHourlyCost: { type: Number, default: null },
    contractorCurrency: { type: String, default: 'USD' },
    reservationDays: { type: Number, default: 14 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CrmSimulatorSettings = mongoose.model<ICrmSimulatorSettings>('CrmSimulatorSettings', schema);
