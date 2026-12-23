import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { ApiError } from '../../../utils/ApiError';
import { Project } from '../../projects/project.model';
import { withTypeDefaults } from './projectTypeDefaults';
import { IssueTemplate } from './issueTemplate.model';

/** Issue templates per project and issue type (AUT-129). */

export interface TemplateInput {
  name?: string;
  issueType?: string | null;
  isDefault?: boolean;
  title?: string | null;
  description?: string;
  checklist?: string[];
  labels?: string[];
  priority?: string | null;
  storyPoints?: number | null;
  timeEstimateMinutes?: number | null;
  customFieldValues?: Record<string, unknown>;
}

async function checkAgainstProject(projectId: string, input: TemplateInput) {
  const found = await Project.findById(projectId).select('issueTypes priorities customFields').lean();
  if (!found) throw new ApiError(404, 'Project not found');
  const project = withTypeDefaults(found);
  if (input.issueType && !(project.issueTypes ?? []).some((t) => t.name === input.issueType) && (project.issueTypes ?? []).length) {
    throw new ApiError(400, `Issue type must be one of: ${(project.issueTypes ?? []).map((t) => t.name).join(', ')}`);
  }
  if (input.priority && (project.priorities ?? []).length && !(project.priorities ?? []).some((p) => p.name === input.priority)) {
    throw new ApiError(400, `Priority must be one of: ${(project.priorities ?? []).map((p) => p.name).join(', ')}`);
  }
  if (input.customFieldValues) {
    const keys = new Set((project.customFields ?? []).filter((f) => f.fieldType !== 'formula').map((f) => f.key));
    const unknown = Object.keys(input.customFieldValues).filter((k) => !keys.has(k));
    if (unknown.length) throw new ApiError(400, `Unknown custom fields: ${unknown.join(', ')}`);
  }
}

function clean(input: TemplateInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (input.name !== undefined) out.name = input.name.trim().slice(0, 120);
  if (input.issueType !== undefined) out.issueType = input.issueType || null;
  if (input.isDefault !== undefined) out.isDefault = input.isDefault;
  if (input.title !== undefined) out.title = input.title?.trim() ? input.title.trim().slice(0, 300) : undefined;
  if (input.description !== undefined) out.description = input.description;
  if (input.checklist !== undefined) out.checklist = input.checklist.map((t) => t.trim()).filter(Boolean).slice(0, 100);
  if (input.labels !== undefined) out.labels = [...new Set(input.labels.map((l) => l.trim()).filter(Boolean))].slice(0, 30);
  if (input.priority !== undefined) out.priority = input.priority || null;
  if (input.storyPoints !== undefined) out.storyPoints = input.storyPoints;
  if (input.timeEstimateMinutes !== undefined) out.timeEstimateMinutes = input.timeEstimateMinutes;
  if (input.customFieldValues !== undefined) out.customFieldValues = input.customFieldValues;
  return out;
}

/** One default per issue type: making this one the default clears the others for the same type. */
async function clearOtherDefaults(projectId: string, issueType: string | null, keepId: unknown) {
  await IssueTemplate.updateMany({ project: projectId, issueType, _id: { $ne: keepId } }, { $set: { isDefault: false } });
}

export async function listTemplates(projectId: string) {
  return IssueTemplate.find({ project: projectId }).sort({ issueType: 1, name: 1 }).lean();
}

export async function createTemplate(projectId: string, input: TemplateInput, userId: string) {
  if (!input.name?.trim()) throw new ApiError(400, 'Give the template a name');
  await checkAgainstProject(projectId, input);
  if (await IssueTemplate.exists({ project: projectId, name: input.name.trim() })) throw new ApiError(409, 'A template with this name already exists');
  const doc = await IssueTemplate.create({ ...clean(input), project: projectId, createdBy: userId });
  if (doc.isDefault) await clearOtherDefaults(projectId, doc.issueType, doc._id);
  return doc.toObject();
}

export async function updateTemplate(projectId: string, templateId: string, input: TemplateInput) {
  const current = await IssueTemplate.findOne({ _id: templateId, project: projectId }).lean();
  if (!current) throw new ApiError(404, 'Template not found');
  await checkAgainstProject(projectId, input);
  if (input.name && input.name.trim() !== current.name && (await IssueTemplate.exists({ project: projectId, name: input.name.trim() }))) {
    throw new ApiError(409, 'A template with this name already exists');
  }
  const set = clean(input);
  const unset: Record<string, 1> = {};
  if ('title' in set && set.title === undefined) {
    delete set.title;
    unset.title = 1;
  }
  const doc = await IssueTemplate.findOneAndUpdate({ _id: templateId }, { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, { new: true }).lean();
  if (doc?.isDefault) await clearOtherDefaults(projectId, doc.issueType, doc._id);
  return doc;
}

export async function deleteTemplate(projectId: string, templateId: string) {
  const res = await IssueTemplate.deleteOne({ _id: templateId, project: projectId });
  if (!res.deletedCount) throw new ApiError(404, 'Template not found');
}

type CreateLike = {
  project: string;
  type?: string;
  title: string;
  description?: string;
  checklist?: Array<{ id: string; text: string; done: boolean }>;
  labels?: string[];
  priority?: string;
  storyPoints?: number | null;
  timeEstimateMinutes?: number;
  customFieldValues?: Record<string, unknown>;
};

/**
 * Fills a new issue from a template: the one named by `template` (id or name), else the default for the issue
 * type; `template: 'none'` uses none. Only fields the caller left empty are filled; labels are added to the
 * caller's; custom fields the caller set win.
 */
export async function applyTemplate<T extends CreateLike>(input: T, template?: string | null): Promise<T & { templateId?: string }> {
  if (template === 'none') return input;
  let tpl;
  if (template) {
    tpl = await IssueTemplate.findOne({
      project: input.project,
      ...(mongoose.Types.ObjectId.isValid(template) ? { _id: template } : { name: template }),
    }).lean();
    if (!tpl) throw new ApiError(400, `No template "${template}" in this project`);
    if (tpl.issueType && input.type && tpl.issueType !== input.type) throw new ApiError(400, `Template "${tpl.name}" is for ${tpl.issueType} issues`);
  } else {
    const type = input.type ?? 'Task';
    tpl = (await IssueTemplate.findOne({ project: input.project, isDefault: true, issueType: type }).lean()) ?? (await IssueTemplate.findOne({ project: input.project, isDefault: true, issueType: null }).lean());
    if (!tpl) return input;
  }
  const out: T & { templateId?: string } = { ...input, templateId: String(tpl._id) };
  if (!out.type && tpl.issueType) out.type = tpl.issueType;
  if (!out.description?.trim() && tpl.description) out.description = tpl.description;
  if (!out.checklist?.length && tpl.checklist?.length) out.checklist = tpl.checklist.map((text) => ({ id: randomUUID(), text, done: false }));
  if (tpl.labels?.length) out.labels = [...new Set([...(out.labels ?? []), ...tpl.labels])];
  if (!out.priority && tpl.priority) out.priority = tpl.priority;
  if (out.storyPoints == null && tpl.storyPoints != null) out.storyPoints = tpl.storyPoints;
  if (out.timeEstimateMinutes == null && tpl.timeEstimateMinutes != null) out.timeEstimateMinutes = tpl.timeEstimateMinutes;
  if (tpl.customFieldValues && Object.keys(tpl.customFieldValues).length) out.customFieldValues = { ...tpl.customFieldValues, ...(out.customFieldValues ?? {}) };
  return out;
}
