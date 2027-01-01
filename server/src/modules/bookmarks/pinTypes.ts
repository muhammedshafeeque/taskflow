/**
 * Things that can be pinned beyond the record graph's types (AUT-393): doc pages and spaces, boards, sprints,
 * saved filters and CRM campaigns. Each has its own access check, title and link, in this one place.
 */
import mongoose from 'mongoose';
import { RECORD_TYPES, isRecordType } from '../links/recordTypes';
import type { GraphAccess, RecordSummary } from '../links/links.service';
import { DocPage } from '../docs/models/docPage.model';
import { DocSpace } from '../docs/models/docSpace.model';
import { DocsActor, roleIn } from '../docs/docs.access';
import { Board } from '../boards/board.model';
import { Sprint } from '../sprints/sprint.model';
import { SavedFilter } from '../savedFilters/savedFilter.model';
import { CrmCampaign } from '../crm/models/crmCampaign.model';
import { Project } from '../projects/project.model';
import type { ModuleId } from '../../shared/constants/moduleAccess';

export const EXTRA_PIN_TYPES = ['doc_page', 'doc_space', 'board', 'sprint', 'saved_filter', 'campaign'] as const;
export type ExtraPinType = (typeof EXTRA_PIN_TYPES)[number];
export const PIN_TYPES = [...RECORD_TYPES, ...EXTRA_PIN_TYPES] as const;
export type PinType = (typeof PIN_TYPES)[number];

export const EXTRA_PIN_LABELS: Record<ExtraPinType, string> = {
  doc_page: 'Doc page',
  doc_space: 'Doc space',
  board: 'Board',
  sprint: 'Sprint',
  saved_filter: 'Saved filter',
  campaign: 'Campaign',
};

export const EXTRA_PIN_MODULES: Record<ExtraPinType, ModuleId> = {
  doc_page: 'pm',
  doc_space: 'pm',
  board: 'pm',
  sprint: 'pm',
  saved_filter: 'pm',
  campaign: 'crm',
};

export function isExtraPinType(v: unknown): v is ExtraPinType {
  return typeof v === 'string' && (EXTRA_PIN_TYPES as readonly string[]).includes(v);
}
export function isPinType(v: unknown): v is PinType {
  return isRecordType(v) || isExtraPinType(v);
}

type Row = Record<string, unknown> & { _id: unknown };
export type ExtraResolved = { visible: Map<string, Omit<RecordSummary, 'type'> & { type: ExtraPinType }>; existing: Set<string> };

const oids = (ids: string[]) => ids.filter((i) => mongoose.Types.ObjectId.isValid(i)).map((i) => new mongoose.Types.ObjectId(i));

async function projectsInWorkspace(access: GraphAccess, ids: unknown[]) {
  const found = await Project.find({ _id: { $in: ids }, taskflowOrganizationId: access.orgOid }).select('_id key name').lean();
  return new Map(found.map((p) => [String(p._id), p as { _id: unknown; key?: string; name?: string }]));
}

/**
 * Of these pinned ids of one type: which exist in the workspace (whoever may see them), and summaries of those
 * the viewer may open now.
 */
export async function resolveExtra(access: GraphAccess, type: ExtraPinType, ids: string[]): Promise<ExtraResolved> {
  const visible: ExtraResolved['visible'] = new Map();
  const existing = new Set<string>();
  const list = oids([...new Set(ids)]);
  if (!list.length) return { visible, existing };
  const moduleOn = await access.can(EXTRA_PIN_MODULES[type], []);
  const add = (id: string, title: string, link: string, subtitle?: string, status?: string) => visible.set(id, { type, id, title, link, subtitle, status });

  if (type === 'doc_page' || type === 'doc_space') {
    const actor = new DocsActor(access.viewer.userId, String(access.orgOid), access.viewer.permissions);
    if (type === 'doc_space') {
      const spaces = (await DocSpace.find({ _id: { $in: list }, taskflowOrganizationId: access.orgOid }).lean()) as unknown as Array<Row & Parameters<typeof roleIn>[0] & { key: string; name: string; archived?: boolean }>;
      for (const sp of spaces) {
        existing.add(String(sp._id));
        if (moduleOn && !sp.archived && (await roleIn(sp, actor))) add(String(sp._id), sp.name, `/docs/${encodeURIComponent(sp.key)}`, sp.key);
      }
      return { visible, existing };
    }
    const pages = (await DocPage.find({ _id: { $in: list }, taskflowOrganizationId: access.orgOid }).select('title spaceId deletedAt').lean()) as unknown as Array<Row & { title: string; spaceId: unknown; deletedAt?: Date | null }>;
    const spaces = new Map(
      ((await DocSpace.find({ _id: { $in: pages.map((p) => p.spaceId) }, taskflowOrganizationId: access.orgOid }).lean()) as unknown as Array<Row & Parameters<typeof roleIn>[0] & { key: string; name: string; archived?: boolean }>).map((s) => [String(s._id), s])
    );
    for (const pg of pages) {
      // A page in the space trash still exists, so a restored page comes back; it is hidden meanwhile.
      existing.add(String(pg._id));
      const sp = spaces.get(String(pg.spaceId));
      if (!moduleOn || !sp || pg.deletedAt || sp.archived || !(await roleIn(sp, actor))) continue;
      add(String(pg._id), pg.title, `/docs/${encodeURIComponent(sp.key)}/pages/${pg._id}`, sp.name);
    }
    return { visible, existing };
  }

  if (type === 'campaign') {
    const rows = (await CrmCampaign.find({ _id: { $in: list }, taskflowOrganizationId: access.orgOid }).select('name status').lean()) as unknown as Array<Row & { name: string; status?: string }>;
    const allowed = await access.can('crm', ['taskflow.crm.campaign.list', 'taskflow.crm.campaign.read']);
    for (const c of rows) {
      existing.add(String(c._id));
      if (allowed) add(String(c._id), c.name, `/crm/campaigns/${c._id}`, 'Campaign', c.status);
    }
    return { visible, existing };
  }

  // Boards, sprints and saved filters belong to a project: it must be in the workspace, and the viewer in it.
  const model = type === 'board' ? Board : type === 'sprint' ? Sprint : SavedFilter;
  const rows = (await (model as mongoose.Model<unknown>).find({ _id: { $in: list } }).select('name project status user').lean()) as unknown as Array<Row & { name: string; project: unknown; status?: string; user?: unknown }>;
  const projects = await projectsInWorkspace(access, rows.map((r) => r.project));
  for (const r of rows) {
    const project = projects.get(String(r.project));
    if (!project) continue;
    existing.add(String(r._id));
    if (!moduleOn || !(await access.canSeeProject(r.project))) continue;
    // A saved filter is its owner's alone.
    if (type === 'saved_filter' && String(r.user) !== access.viewer.userId) continue;
    const pid = String(r.project);
    const link =
      type === 'board'
        ? `/projects/${pid}/boards?board=${r._id}`
        : type === 'sprint'
          ? `/projects/${pid}/sprints/${r._id}/report`
          : `/projects/${pid}/issues?savedFilter=${r._id}`;
    add(String(r._id), r.name, link, project.name, type === 'sprint' ? r.status : undefined);
  }
  return { visible, existing };
}
