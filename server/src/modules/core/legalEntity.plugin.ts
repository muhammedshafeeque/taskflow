import mongoose, { Schema } from 'mongoose';

/**
 * AUT-195: documents that a legal entity issues (invoices, bills, payslips, purchase orders, contracts) get a
 * `legalEntityId`. A new one without it takes the project's entity, then the customer account's, then the
 * workspace's default entity. Models are looked up by name so this file imports none of them.
 */
export function legalEntityPlugin(schema: Schema, opts: { projectField?: string; accountField?: string } = {}) {
  schema.add({ legalEntityId: { type: Schema.Types.ObjectId, ref: 'LegalEntity', index: true } });
  schema.pre('save', async function () {
    const doc = this as unknown as { isNew: boolean; get: (k: string) => unknown; set: (k: string, v: unknown) => void };
    if (!doc.isNew || doc.get('legalEntityId') || !doc.get('taskflowOrganizationId')) return;
    const id = await defaultEntityFor(doc.get('taskflowOrganizationId') as mongoose.Types.ObjectId, {
      projectId: opts.projectField ? (doc.get(opts.projectField) as mongoose.Types.ObjectId | undefined) : undefined,
      accountId: opts.accountField ? (doc.get(opts.accountField) as mongoose.Types.ObjectId | undefined) : undefined,
    });
    if (id) doc.set('legalEntityId', id);
  });
}

const modelOr = (name: string) => (mongoose.modelNames().includes(name) ? mongoose.model(name) : null);

/** The entity a new document defaults to: its project's, its account's, then the workspace's default. */
export async function defaultEntityFor(
  orgId: mongoose.Types.ObjectId | string,
  from: { projectId?: mongoose.Types.ObjectId | string | null; accountId?: mongoose.Types.ObjectId | string | null } = {}
): Promise<mongoose.Types.ObjectId | undefined> {
  const live = async (id: unknown) => {
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return undefined;
    const e = await modelOr('LegalEntity')?.findOne({ _id: id, taskflowOrganizationId: orgId, archived: { $ne: true } }).select('_id').lean();
    return (e as { _id?: mongoose.Types.ObjectId } | null)?._id;
  };
  for (const [model, id] of [['Project', from.projectId], ['CrmAccount', from.accountId]] as const) {
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) continue;
    const owner = await modelOr(model)?.findById(id).select('legalEntityId').lean();
    const found = await live((owner as { legalEntityId?: unknown } | null)?.legalEntityId);
    if (found) return found;
  }
  const d = await modelOr('LegalEntity')?.findOne({ taskflowOrganizationId: orgId, isDefault: true, archived: { $ne: true } }).select('_id').lean();
  return (d as { _id?: mongoose.Types.ObjectId } | null)?._id;
}
