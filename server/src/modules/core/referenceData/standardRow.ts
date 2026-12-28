
/**
 * Fields every row of a standard list carries (AUT-256), so loading the list again knows what it may change:
 * - origin: "standard" rows came from a shipped file, "custom" rows were added by people and are never touched;
 * - customized: standard fields people changed on this row, which updates leave alone;
 * - retired: the source no longer has the row. It is kept (old records may use it) and is never deleted;
 * - dataVersion: the file version the row was last loaded from.
 * Whether a row is switched on is never changed by an update.
 */
export interface StandardRowFields {
  origin?: 'standard' | 'custom';
  customized?: string[];
  retired?: boolean;
  dataVersion?: string;
}

export const standardRowFields = {
  origin: { type: String, enum: ['standard', 'custom'] },
  customized: { type: [String], default: undefined },
  retired: { type: Boolean },
  dataVersion: { type: String },
};

