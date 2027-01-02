import { Router, type Request } from 'express';
import { addedCurrencyDigits } from '../../shared/money';
import multer from 'multer';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission, requirePermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './core.controller';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { grantActorOf } from '../auth/grantGuard';
import { assertCanChangeInstallSettings, describePlatformSettings, getInstallSettings, updatePlatformSettings, WORKSPACE_SETTING_FIELDS } from '../platformSettings/platformSettings.service';
import { getPlatformEnabledModules, listRegions, loadStandardCurrencies } from './core.service';
import { credits, jobStatus, listDataSets, previewLoad, startLoad } from './referenceData/registry';
import { addListEntry, renameListEntry } from './referenceData/listEntries';
import { addPublicHoliday, deletePublicHoliday, fillPublicHolidaysFromRulesAs, listPublicHolidays, storedHolidayPlaces, updatePublicHoliday, uploadPublicHolidays } from './referenceData/publicHolidayData';
import { holidayPlaces } from './referenceData/holidays';
import { matchPlaceCodes, unmatchedPlaces } from './referenceData/placeCodes';
import { joinIndustry, unmatchedIndustries } from '../crm/industries';
import { loadSkillFile, skillFileCredits } from '../resources/skillsLibrary';
import { suggestJobTitles } from '../hrms/jobTitles';
import { hsnSacCredits, hsnSacStatus, loadHsnSacFile } from '../billing/hsnSac';
import { ifscCredits, ifscStatus, loadIfscFile } from '../hrms/ifsc';
import { callingCodes, readPhone } from './referenceData/phone';
import { convertPhoneNumbers, unconvertedPhones } from './referenceData/phoneNumbers';
import { companyCountry } from './phoneFields.plugin';
import { loadedPostalCountries, loadPostalCodes, lookupPostalCode, searchPostalPlaces } from './referenceData/postalCodes';
import './referenceData/dataSets';
import { assignLegalEntity, createLegalEntity, listLegalEntities, updateLegalEntity } from './legalEntity.service';
import { regionalFor, setMyRegional, setWorkspaceRegional } from './regional';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { convert as convertAmount, getExchangeRateSettings, updateExchangeRateSettings } from './fx.service';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { accessProfile, explainAccess } from '../auth/accessExplain.service';
import { setupStatus } from './setupRegistry';
import { recentFailedSignIns, securityOverview } from './security.service';
import * as sso from '../auth/sso/sso.service';
import { ApiError } from '../../utils/ApiError';
import { workspaceDefaults } from './workspaceDefaults';
import { getReminderSettings, saveReminderSettings } from '../reminders/reminderSettings';
import { listPickLists, mergePickOption, savePickList } from './pickLists';
import './pickListsCatalog';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;

const companyRead = [C.COMPANY.READ, C.COMPANY.UPDATE];
const companyUpdate = [C.COMPANY.UPDATE];
const currencyRead = [C.CURRENCY.READ, C.CURRENCY.MANAGE, C.COMPANY.READ];
const currencyManage = [C.CURRENCY.MANAGE];
const rateRead = [C.EXCHANGE_RATE.READ, C.EXCHANGE_RATE.MANAGE, C.COMPANY.READ];
const rateManage = [C.EXCHANGE_RATE.MANAGE];
const modulesManage = [C.MODULES.MANAGE];
const reminderRead = [C.COMPANY.READ, C.COMPANY.UPDATE, TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.SETTINGS.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.SLA.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS.LICENSE.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE];

const router = Router();
router.use(authMiddleware);

router.get('/modules', asyncHandler(ctrl.getPlatformModules));
const activeOrg = (req: unknown) => (req as { activeOrganizationId?: string }).activeOrganizationId;
router.get('/preferences', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await describePlatformSettings(activeOrg(req)) });
}));
/**
 * AUT-191: two-factor, the idle timeout and the default role are saved for the workspace you are in. The rest, and
 * anything sent with scope "install", are the server's defaults, which only a platform administrator changes. A
 * server-wide field sent back unchanged (the preferences form sends them all) is left alone.
 */
router.patch(
  '/preferences',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    const { scope, ...input } = (req.body ?? {}) as Record<string, unknown>;
    const orgId = activeOrg(req);
    const actor = grantActorOf(req);
    const installScope = scope === 'install' || !orgId;
    const install = (await getInstallSettings()) as Record<string, unknown>;
    const ws: Record<string, unknown> = {};
    const inst: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined) continue;
      if (!installScope && (WORKSPACE_SETTING_FIELDS as readonly string[]).includes(k)) ws[k] = v;
      else if (installScope || JSON.stringify(v) !== JSON.stringify(install[k])) inst[k] = v;
    }
    if (Object.keys(inst).length) {
      assertCanChangeInstallSettings(actor);
      await updatePlatformSettings(inst as never, actor);
    }
    if (Object.keys(ws).length) await updatePlatformSettings(ws as never, actor, { orgId });
    res.json({ success: true, data: await describePlatformSettings(orgId) });
  })
);
/** Core → Security: workspace 2FA policy and who has set it up. Changed through PATCH /preferences. */
router.get(
  '/security',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
    res.json({ success: true, data: await securityOverview(orgId) });
  })
);
/** The workspace's own single sign-on and SCIM provisioning (AUT-177). */
const ssoManage = requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]);
const wsOf = (req: unknown) => {
  const id = (req as { activeOrganizationId?: string }).activeOrganizationId;
  if (!id) throw new ApiError(400, 'Choose a workspace first');
  return id;
};
router.get('/sso/connections', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.listConnections(wsOf(req)) });
}));
router.post('/sso/connections', ssoManage, asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await sso.createConnection(wsOf(req), req.body ?? {}, grantActorOf(req)) });
}));
router.patch('/sso/connections/:id', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.updateConnection(wsOf(req), req.params.id, req.body ?? {}, grantActorOf(req)) });
}));
router.delete('/sso/connections/:id', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.deleteConnection(wsOf(req), req.params.id, grantActorOf(req)) });
}));
router.post('/sso/connections/:id/scim-token', ssoManage, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await sso.rotateScimToken(wsOf(req), req.params.id, grantActorOf(req)) });
}));
/** Recent failed sign-ins of this workspace's people (AUT-178). */
router.get(
  '/security/failed-sign-ins',
  requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE]),
  asyncHandler(async (req, res) => {
    const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
    res.json({ success: true, data: await recentFailedSignIns(orgId, Number(req.query.days) || 7) });
  })
);
/** Why someone can or can't do something (AUT-98): people of this workspace only, for those who may see users and roles. */
const accessReaders = [requirePermission(TASK_FLOW_PERMISSIONS.AUTH.USER.READ), requireAnyPermission([TASK_FLOW_PERMISSIONS.AUTH.ROLE.READ, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL])];
const viewerOf = (req: Request) => ({ orgId: req.activeOrganizationId, userId: req.user!.id, permissions: req.user!.permissions ?? [] });
router.get('/access/explain', ...accessReaders, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await explainAccess(viewerOf(req), req.query) });
}));
router.get('/access/profile', ...accessReaders, asyncHandler(async (req, res) => {
  res.json({ success: true, data: await accessProfile(viewerOf(req), req.query) });
}));
/** Settings still missing (AUT-97). Everyone may ask; they get only the checks they could fix. */
router.get('/setup-status', asyncHandler(async (req, res) => {
  const { activeOrganizationId: orgId, user } = req as typeof req & { activeOrganizationId?: string; user?: { permissions?: string[] } };
  res.json({ success: true, data: orgId ? await setupStatus(orgId, user?.permissions ?? []) : { items: [], open: 0 } });
}));
/** Decimal places of currencies added by hand, so the web app rounds and shows them right (AUT-368). Everyone may ask. */
router.get('/currency-digits', (_req, res) => {
  res.json({ success: true, data: addedCurrencyDigits() });
});
/** Lightweight people picker for forms: active members of the current workspace. */
router.get('/people', asyncHandler(async (req, res) => {
  const orgId = (req as typeof req & { activeOrganizationId?: string }).activeOrganizationId;
  if (!orgId) return void res.json({ success: true, data: [] });
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' }).populate('user', 'name email enabled isServiceAccount').lean();
  const data = members
    .map((m) => m.user as unknown as { _id: unknown; name?: string; email?: string; enabled?: boolean; isServiceAccount?: boolean } | null)
    .filter((u) => u && u.enabled !== false && !u.isServiceAccount)
    .map((u) => ({ _id: String(u!._id), name: u!.name ?? u!.email, email: u!.email }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  res.json({ success: true, data });
}));
router.patch('/modules', requireAnyPermission(modulesManage), asyncHandler(ctrl.updatePlatformModules));

router.get('/company', requireAnyPermission(companyRead), asyncHandler(ctrl.getCompany));
router.patch('/company', requireAnyPermission(companyUpdate), asyncHandler(ctrl.updateCompany));

// ── Legal entities and branches (AUT-195) ───────────────────────────────────
const uidOf = (req: unknown) => (req as { user?: { id?: string } }).user?.id ?? '';
const canUpdateCompany = (req: unknown) => userHasPermission((req as { user?: { permissions?: string[] } }).user?.permissions ?? [], C.COMPANY.UPDATE);
router.get('/entities', requireAnyPermission(companyRead), asyncHandler(async (req, res) => {
  // Full bank account numbers only for people who manage the company, and only when asked.
  const reveal = req.query.reveal === 'true' && canUpdateCompany(req);
  res.json({ success: true, data: await listLegalEntities(requireWorkspaceId(activeOrg(req)), { includeArchived: req.query.archived === 'true', reveal }) });
}));
router.post('/entities', requireAnyPermission(companyUpdate), asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await createLegalEntity(requireWorkspaceId(activeOrg(req)), req.body ?? {}, uidOf(req)) });
}));
router.patch('/entities/:id', requireAnyPermission(companyUpdate), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await updateLegalEntity(requireWorkspaceId(activeOrg(req)), req.params.id, req.body ?? {}, uidOf(req)) });
}));
/** Which entity a project's or a customer account's documents default to. */
router.put('/entities/:id/assign', requireAnyPermission(companyUpdate), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await assignLegalEntity(requireWorkspaceId(activeOrg(req)), req.params.id, req.body ?? {}, uidOf(req)) });
}));

// ── Regional formats (AUT-195) ──────────────────────────────────────────────
router.get('/regional', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await regionalFor(activeOrg(req), uidOf(req)) });
}));
router.put('/regional', requireAnyPermission(companyUpdate), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await setWorkspaceRegional(requireWorkspaceId(activeOrg(req)), req.body ?? {}, uidOf(req)) });
}));
/** Anyone signed in sets their own; null goes back to the workspace's. */
/** When each reminder is sent, per workspace (AUT-242). Anyone in Core settings sees it; each module's admins change theirs. */
const permsOf = (req: Request) => ((req as Request & { user?: { permissions?: string[] } }).user?.permissions ?? []);
router.get('/reminders', requireAnyPermission(reminderRead), asyncHandler(async (req, res) => {
  const orgId = requireWorkspaceId(activeOrg(req));
  res.json({ success: true, data: await getReminderSettings(orgId, permsOf(req), await getPlatformEnabledModules(orgId)) });
}));
router.put('/reminders', requireAnyPermission(reminderRead), asyncHandler(async (req, res) => {
  const orgId = requireWorkspaceId(activeOrg(req));
  res.json({ success: true, data: await saveReminderSettings(orgId, uidOf(req)!, permsOf(req), req.body, await getPlatformEnabledModules(orgId)) });
}));
/** Editable pick lists (AUT-245): every member reads the options; each list's admins change it. */
router.get('/pick-lists', asyncHandler(async (req, res) => {
  const orgId = requireWorkspaceId(activeOrg(req));
  res.json({ success: true, data: await listPickLists(orgId, permsOf(req), await getPlatformEnabledModules(orgId)) });
}));
router.put('/pick-lists/:key', asyncHandler(async (req, res) => {
  const orgId = requireWorkspaceId(activeOrg(req));
  res.json({ success: true, data: await savePickList(orgId, req.params.key, uidOf(req), permsOf(req), req.body ?? {}) });
}));
router.post('/pick-lists/:key/merge', asyncHandler(async (req, res) => {
  const orgId = requireWorkspaceId(activeOrg(req));
  res.json({ success: true, data: await mergePickOption(orgId, req.params.key, uidOf(req), permsOf(req), String(req.body?.from ?? ''), String(req.body?.into ?? '')) });
}));
/** Defaults that forms start from, for everyone in the workspace (AUT-240). */
router.get('/defaults', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await workspaceDefaults(activeOrg(req)) });
}));
router.put('/regional/me', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await setMyRegional(activeOrg(req), uidOf(req), req.body ?? {}) });
}));

router.get('/currencies', requireAnyPermission(currencyRead), asyncHandler(ctrl.listCurrencies));
/** Countries and their regions are not sensitive: any member of the workspace reads them, e.g. on the lead form (AUT-258). */
router.get('/countries', asyncHandler(ctrl.listCountries));
router.get('/regions', asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await listRegions({ country: q.country, q: q.q, limit: Number(q.limit) || undefined }) });
}));

/**
 * Phone numbers (AUT-261): calling codes for the phone field, and how a typed number reads (its international form,
 * or a gentle warning). Not sensitive: any member of the workspace may use them. The country defaults to the
 * company's.
 */
router.get('/phone/codes', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: callingCodes() });
}));
router.get('/phone/check', asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const country = String(q.country ?? '').trim() || (await companyCountry(activeOrg(req)));
  res.json({ success: true, data: { ...readPhone(String(q.number ?? '').slice(0, 64), country), defaultCountry: country || null } });
}));

/**
 * Postal codes (AUT-260): the places a PIN or ZIP code covers, and places by the start of their name, in a country
 * whose GeoNames file was loaded. Not sensitive: any member of the workspace may look them up.
 */
/** Job title suggestions while typing (AUT-265): the company's own titles first, then the standard list. Any member. */
router.get('/job-titles/suggest', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await suggestJobTitles(toOrgOid(requireWorkspaceId(activeOrg(req))), req.query.q) });
}));
router.get('/postal-codes', asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await lookupPostalCode(q.country, String(q.code ?? '').slice(0, 20)) });
}));
router.get('/postal-codes/places', asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  res.json({ success: true, data: await searchPostalPlaces(q.country, String(q.q ?? '').slice(0, 60), Number(q.limit) || undefined) });
}));

// ── Standard lists (AUT-256) ────────────────────────────────────────────────
const referenceRead = [C.CURRENCY.READ, C.CURRENCY.MANAGE, C.COMPANY.READ, C.COMPANY.UPDATE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE];
const placesFix = [C.COMPANY.UPDATE, TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE];
router.get('/reference-data', requireAnyPermission(referenceRead), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listDataSets(grantActorOf(req), activeOrg(req)) });
}));
/** Where the data came from and the credit its licence asks for. Anyone signed in may read it. */
router.get('/reference-data/credits', asyncHandler(async (_req, res) => {
  res.json({ success: true, data: [...credits(), ...(await skillFileCredits()), ...(await hsnSacCredits()), ...(await ifscCredits())] });
}));
/** Country and region text in this workspace that matched no code, for someone to correct (AUT-258, AUT-259). */
router.get('/reference-data/unmatched-places', requireAnyPermission(placesFix), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await unmatchedPlaces(toOrgOid(requireWorkspaceId(activeOrg(req)))) });
}));
router.post('/reference-data/match-places', requireAnyPermission(placesFix), asyncHandler(async (req, res) => {
  const orgOid = toOrgOid(requireWorkspaceId(activeOrg(req)));
  const matched = await matchPlaceCodes(orgOid);
  res.json({ success: true, data: { matched, unmatched: await unmatchedPlaces(orgOid) } });
}));
/** Industry text that names no industry for certain, and joining it to one (AUT-263). */
router.get('/reference-data/unmatched-industries', requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE]), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await unmatchedIndustries(toOrgOid(requireWorkspaceId(activeOrg(req)))) });
}));
router.post('/reference-data/join-industry', requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE]), asyncHandler(async (req, res) => {
  const orgOid = toOrgOid(requireWorkspaceId(activeOrg(req)));
  const joined = await joinIndustry(orgOid, req.body?.text, req.body?.key, (req as { user?: { id: string } }).user?.id);
  res.json({ success: true, data: { joined, unmatched: await unmatchedIndustries(orgOid) } });
}));
/** Phone numbers in this workspace with no international form (no country, or not readable), per kind of record (AUT-261). */
router.get('/reference-data/unconverted-phones', requireAnyPermission(placesFix), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await unconvertedPhones(toOrgOid(requireWorkspaceId(activeOrg(req)))) });
}));
router.post('/reference-data/convert-phones', requireAnyPermission(placesFix), asyncHandler(async (req, res) => {
  const orgOid = toOrgOid(requireWorkspaceId(activeOrg(req)));
  const converted = await convertPhoneNumbers(orgOid);
  res.json({ success: true, data: { converted, unconverted: await unconvertedPhones(orgOid) } });
}));
/** Countries whose postal codes are loaded (AUT-260). */
router.get('/reference-data/postal-codes', requireAnyPermission(referenceRead), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await loadedPostalCountries(grantActorOf(req)) });
}));
/**
 * Load one country's postal codes from the GeoNames file a platform administrator uploads (the zip, or the .txt in
 * it). The server never downloads it. Loading a country again replaces its rows.
 */
const geonamesUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 80 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(zip|txt)$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Upload the GeoNames file: a .zip or a .txt'))),
}).single('file');
router.post('/reference-data/postal-codes', (req, res, next) => {
  geonamesUpload(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
      return;
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new ApiError(400, 'Choose the GeoNames file to upload');
  const country = String((req.body as Record<string, unknown> | undefined)?.country ?? '').trim() || undefined;
  res.json({ success: true, data: await loadPostalCodes(grantActorOf(req), { buffer: file.buffer, filename: file.originalname }, country) });
}));
// Public holidays kept as data by a platform administrator (AUT-417). Each call checks for a platform administrator,
// and the routes that change the list also need a settings-manage right, so a read-only role never reaches them.
const publicHolidaysWrite = [TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE];
router.get('/reference-data/public-holidays/places', requireAnyPermission(referenceRead), asyncHandler(async (_req, res) => {
  // What is saved, and the countries and states the built-in rules know, to start a new list from.
  res.json({ success: true, data: { saved: await storedHolidayPlaces(), rules: holidayPlaces() } });
}));
router.get('/reference-data/public-holidays', requireAnyPermission(referenceRead), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listPublicHolidays(grantActorOf(req), req.query) });
}));
router.post('/reference-data/public-holidays', requireAnyPermission(publicHolidaysWrite), asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, data: await addPublicHoliday(grantActorOf(req), req.body ?? {}) });
}));
router.post('/reference-data/public-holidays/fill-from-rules', requireAnyPermission(publicHolidaysWrite), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await fillPublicHolidaysFromRulesAs(grantActorOf(req), req.body ?? {}) });
}));
const holidayUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(csv|xlsx)$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Upload a .csv or .xlsx file'))),
}).single('file');
router.post('/reference-data/public-holidays/upload', requireAnyPermission(publicHolidaysWrite), (req, res, next) => {
  holidayUpload(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
      return;
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new ApiError(400, 'Choose a .csv or .xlsx file to upload');
  res.json({ success: true, data: await uploadPublicHolidays(grantActorOf(req), { buffer: file.buffer, filename: file.originalname }, (req.body ?? {}) as Record<string, unknown>) });
}));
router.patch('/reference-data/public-holidays/:id', requireAnyPermission(publicHolidaysWrite), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await updatePublicHoliday(grantActorOf(req), req.params.id, req.body ?? {}) });
}));
router.delete('/reference-data/public-holidays/:id', requireAnyPermission(publicHolidaysWrite), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await deletePublicHoliday(grantActorOf(req), req.params.id) });
}));
/** Add ESCO or O*NET skills from the file a platform administrator downloaded (AUT-264). */
const skillsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(csv|txt|tsv)$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Upload the ESCO skills .csv or the O*NET Technology Skills .txt'))),
}).single('file');
router.post('/reference-data/skills-file', (req, res, next) => {
  skillsUpload(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
      return;
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new ApiError(400, 'Choose the ESCO or O*NET file to upload');
  const version = String((req.body as Record<string, unknown> | undefined)?.version ?? '').trim() || 'as uploaded';
  res.json({ success: true, data: await loadSkillFile(file.buffer.toString('utf8'), file.originalname, version, grantActorOf(req)) });
}));
/** HSN and SAC codes (AUT-266) from the GST portal's Excel file, which a platform administrator downloads. */
const hsnUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.(xlsx|csv)$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Upload the HSN/SAC Excel file (.xlsx) or a .csv'))),
}).single('file');
router.get('/reference-data/hsn-sac', requireAnyPermission(referenceRead), asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await hsnSacStatus() });
}));
router.post('/reference-data/hsn-sac', (req, res, next) => {
  hsnUpload(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
      return;
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new ApiError(400, 'Choose the HSN/SAC file to upload');
  const version = String((req.body as Record<string, unknown> | undefined)?.version ?? '').trim() || new Date().toISOString().slice(0, 10);
  res.json({ success: true, data: await loadHsnSacFile(file.buffer, file.originalname, version, grantActorOf(req)) });
}));
/** Indian bank branches (AUT-270): the release file IFSC.csv from github.com/razorpay/ifsc, loaded by a platform administrator. */
const ifscUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 120 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (/\.csv$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Upload IFSC.csv from the release page'))),
}).single('file');
router.get('/reference-data/ifsc', requireAnyPermission(referenceRead), asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await ifscStatus() });
}));
router.post('/reference-data/ifsc', (req, res, next) => {
  ifscUpload(req, res, (err: unknown) => {
    if (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Upload failed' });
      return;
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const file = (req as Request & { file?: { buffer: Buffer; originalname: string } }).file;
  if (!file) throw new ApiError(400, 'Choose IFSC.csv to upload');
  const version = String((req.body as Record<string, unknown> | undefined)?.version ?? '').trim() || new Date().toISOString().slice(0, 10);
  res.json({ success: true, data: await loadIfscFile(file.buffer, file.originalname, version, grantActorOf(req)) });
}));
router.get('/reference-data/jobs/:jobId', asyncHandler(async (req, res) => {
  res.json({ success: true, data: jobStatus(req.params.jobId, grantActorOf(req)) });
}));
/**
 * Add an entry of the company's own to currencies, countries or regions, or rename one (AUT-361). These lists are
 * shared by the whole server, so only a platform administrator with the list's permission may. Loading the list
 * again keeps both.
 */
router.post('/reference-data/:id/entries', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await addListEntry(req.params.id, (req.body ?? {}) as Record<string, unknown>, grantActorOf(req)) });
}));
router.patch('/reference-data/:id/entries/:key', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await renameListEntry(req.params.id, req.params.key, (req.body ?? {}) as Record<string, unknown>, grantActorOf(req)) });
}));
/** What loading would add, change and retire. Who may load is checked per data set. */
router.get('/reference-data/:id/preview', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await previewLoad(req.params.id, grantActorOf(req), activeOrg(req)) });
}));
/** Starts the load in the background; follow it with GET /reference-data/jobs/:jobId. */
router.post('/reference-data/:id/load', asyncHandler(async (req, res) => {
  res.status(202).json({ success: true, data: startLoad(req.params.id, grantActorOf(req), activeOrg(req)) });
}));
router.post('/currencies/load-standard', requireAnyPermission(currencyManage), asyncHandler(async (_req, res) => {
  res.json({ success: true, data: await loadStandardCurrencies((_req as { user?: { id?: string } }).user?.id) });
}));
router.patch(
  '/currencies/:code',
  requireAnyPermission(currencyManage),
  asyncHandler(ctrl.setCurrencyActive)
);

router.get('/exchange-rates', requireAnyPermission(rateRead), asyncHandler(ctrl.listExchangeRates));
/** Daily sync, provider, locked currencies and when a rate counts as out of date (AUT-194). */
router.get('/exchange-rates/settings', requireAnyPermission(rateRead), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await getExchangeRateSettings(requireWorkspaceId(activeOrg(req))) });
}));
router.put('/exchange-rates/settings', requireAnyPermission(rateManage), asyncHandler(async (req, res) => {
  const userId = (req as { user?: { id?: string } }).user?.id ?? '';
  res.json({ success: true, data: await updateExchangeRateSettings(requireWorkspaceId(activeOrg(req)), req.body ?? {}, userId) });
}));
/** Convert an amount with the workspace's rates on a day (AUT-194). */
router.get('/exchange-rates/convert', requireAnyPermission(rateRead), asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const amount = Number(q.amount);
  if (!Number.isFinite(amount)) throw new ApiError(400, 'amount must be a number');
  const on = q.on ? new Date(q.on) : new Date();
  if (Number.isNaN(on.getTime())) throw new ApiError(400, 'on must be a date');
  const result = await convertAmount(requireWorkspaceId(activeOrg(req)), amount, String(q.from ?? ''), String(q.to ?? ''), on);
  res.json({ success: true, data: { amount, from: String(q.from ?? '').toUpperCase(), to: String(q.to ?? '').toUpperCase(), on, result } });
}));
router.post(
  '/exchange-rates/sync',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.syncExchangeRates)
);
router.put(
  '/exchange-rates/:code',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.setExchangeRate)
);
router.delete(
  '/exchange-rates/record/:id',
  requireAnyPermission(rateManage),
  asyncHandler(ctrl.deleteExchangeRate)
);
router.get(
  '/exchange-rates/:code/history',
  requireAnyPermission(rateRead),
  asyncHandler(ctrl.getExchangeRateHistory)
);

export const coreRoutes = router;
