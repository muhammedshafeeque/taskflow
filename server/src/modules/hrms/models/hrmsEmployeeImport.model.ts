import mongoose, { Schema } from 'mongoose';

/** One employee import (AUT-102): who ran it, and what happened to each row. Holds no pay. */
const schema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    fileName: { type: String, default: '' },
    status: { type: String, enum: ['running', 'done', 'failed'], default: 'running' },
    rows: { type: Number, default: 0 },
    created: { type: Number, default: 0 },
    skipped: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    /** Rows left out, and people added with something still to do (such as an invite that failed). */
    problems: { type: [new Schema({ row: Number, name: String, reason: String, created: Boolean }, { _id: false })], default: [] },
    importedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// One import at a time per workspace: the same file sent twice must not add everyone twice.
schema.index({ taskflowOrganizationId: 1 }, { unique: true, partialFilterExpression: { status: 'running' }, name: 'one_running_import' });

export const HrmsEmployeeImport = mongoose.model('HrmsEmployeeImport', schema);
