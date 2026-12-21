/**
 * Recruiting copilot (AUT-115): helps recruiters at each step of hiring, and decides nothing.
 *
 * - A job description drafted from an approved hiring request, for the recruiter to edit.
 * - A CV compared with the job's must-have and nice-to-have skills: what is met, with quotes from the CV that are
 *   checked word for word, and what is missing. It is an aid to sort. It never rejects, advances or ranks without reasons.
 * - An interview kit per stage: questions for the job's skills and level, with what a good answer covers.
 * - Rough interview notes turned into the recommendation form, which the interviewer checks and confirms.
 *
 * Fairness: before anything about a candidate is sent, who they are (name, photo, age, gender, marital status, family,
 * nationality, religion, address, contact details) is taken out (see anonymise.ts). Nothing here changes a candidate's
 * stage or status. Every use is recorded against the candidate.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { runAiJson, type AiActor, type AiNote } from '../../ai/layer/ai.layer';
import { plain } from '../../ai/ai.service';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { Organization } from '../../organizations/organization.model';
import { User } from '../../auth/user.model';
import type { Reach } from '../dataScope';
import { HrmsHiringRequest } from '../models/hrmsHiringRequest.model';
import { HrmsCandidate, HrmsJobOpening } from '../models/hrmsPeople.model';
import { assertCandidateJobInReach } from '../people.service';
import { anonymise, locate, REMOVED_KINDS, type RemovedCounts } from './anonymise';

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const FEATURE = 'recruiting_copilot' as const;
const isId = (v: unknown) => mongoose.isValidObjectId(String(v ?? ''));

// ── Audit ────────────────────────────────────────────────────────────────

export type RecruitingAiKind = 'job_description' | 'cv_match' | 'interview_kit' | 'interview_feedback';
const useSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    kind: { type: String, enum: ['job_description', 'cv_match', 'interview_kit', 'interview_feedback'], required: true },
    candidateId: { type: Schema.Types.ObjectId, ref: 'HrmsCandidate' },
    jobId: { type: Schema.Types.ObjectId, ref: 'HrmsJobOpening' },
    hiringRequestId: { type: Schema.Types.ObjectId, ref: 'HrmsHiringRequest' },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    aiActivityId: { type: String },
    /** What was taken out before sending, by kind. */
    removed: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false }
);
useSchema.index({ taskflowOrganizationId: 1, candidateId: 1, createdAt: -1 });
export const HrmsRecruitingAiUse = mongoose.model('HrmsRecruitingAiUse', useSchema);

async function record(actor: AiActor, kind: RecruitingAiKind, ids: { candidateId?: unknown; jobId?: unknown; hiringRequestId?: unknown }, ai: AiNote, removed: RemovedCounts = {}) {
  await HrmsRecruitingAiUse.create({ taskflowOrganizationId: actor.orgId, kind, ...ids, userId: actor.userId, aiActivityId: ai.id, removed });
}

const KIND_LABEL: Record<RecruitingAiKind, string> = { job_description: 'Job description drafted', cv_match: 'CV compared with the job', interview_kit: 'Interview kit drafted', interview_feedback: 'Interview notes turned into feedback' };

/** Every use of AI for one candidate, newest first: the audit (AUT-115). */
export async function aiUseFor(ws: string | null | undefined, candidateId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const c = await loadCandidate(orgOid, candidateId);
  await assertCandidateJobInReach(reach, c.jobId);
  const rows = await HrmsRecruitingAiUse.find({ taskflowOrganizationId: orgOid, $or: [{ candidateId: c._id }, { jobId: c.jobId, kind: 'interview_kit' }] }).sort({ createdAt: -1 }).limit(200).lean();
  const people = new Map((await User.find({ _id: { $in: rows.map((r) => r.userId) } }).select('name').lean()).map((u) => [String(u._id), u.name as string]));
  return rows.map((r) => ({
    at: r.createdAt,
    kind: r.kind as RecruitingAiKind,
    what: KIND_LABEL[r.kind as RecruitingAiKind],
    by: people.get(String(r.userId)) ?? 'Someone',
    removed: Object.entries((r.removed ?? {}) as RemovedCounts).map(([k, n]) => `${n} ${REMOVED_KINDS[k as keyof typeof REMOVED_KINDS] ?? k}`),
    aiActivityId: r.aiActivityId,
  }));
}

// ── Loading ──────────────────────────────────────────────────────────────

async function loadCandidate(orgOid: mongoose.Types.ObjectId, id: string, withCv = false) {
  if (!isId(id)) throw new ApiError(404, 'Candidate not found');
  const q = HrmsCandidate.findOne({ _id: id, taskflowOrganizationId: orgOid });
  const c = await (withCv ? q.select('+cvText') : q).lean();
  if (!c) throw new ApiError(404, 'Candidate not found');
  return c;
}

async function loadJob(orgOid: mongoose.Types.ObjectId, id: unknown) {
  if (!isId(id)) throw new ApiError(404, 'Job not found');
  const job = await HrmsJobOpening.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!job) throw new ApiError(404, 'Job not found');
  return job;
}

const strList = (v: unknown, max: number, len = 300) => (Array.isArray(v) ? v : []).map((x) => String(x ?? '').trim().slice(0, len)).filter(Boolean).slice(0, max);
const RULES = 'Judge only job-related skills, experience and evidence. Never guess or mention age, gender, origin, religion, family, health or appearance.';

// ── Job description ──────────────────────────────────────────────────────

export interface JobDescriptionDraft {
  title: string;
  summary: string;
  responsibilities: string[];
  mustHave: string[];
  niceToHave: string[];
  /** The whole description, ready for the careers page. */
  description: string;
}

export function cleanJobDescription(raw: Record<string, unknown>, fallbackTitle: string): JobDescriptionDraft {
  const title = String(raw.title ?? '').trim().slice(0, 120) || fallbackTitle;
  const summary = String(raw.summary ?? '').trim().slice(0, 2000);
  const responsibilities = strList(raw.responsibilities, 12);
  const mustHave = strList(raw.mustHave, 12, 120);
  const niceToHave = strList(raw.niceToHave, 12, 120);
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join('\n');
  const description = String(raw.description ?? '').trim().slice(0, 10_000) ||
    [summary, responsibilities.length ? `## What you will do\n${list(responsibilities)}` : '', mustHave.length ? `## What you need\n${list(mustHave)}` : '', niceToHave.length ? `## Nice to have\n${list(niceToHave)}` : ''].filter(Boolean).join('\n\n');
  return { title, summary, responsibilities, mustHave, niceToHave, description };
}

export async function draftJobDescription(actor: AiActor, hiringRequestId: string): Promise<JobDescriptionDraft & { ai: AiNote }> {
  const orgOid = toOrgOid(actor.orgId);
  if (!isId(hiringRequestId)) throw new ApiError(404, 'Hiring request not found');
  const req = await HrmsHiringRequest.findOne({ _id: hiringRequestId, taskflowOrganizationId: orgOid }).lean();
  if (!req) throw new ApiError(404, 'Hiring request not found');
  if (req.status !== 'approved' && req.status !== 'opened') throw new ApiError(409, 'Only an approved hiring request has a job description drafted');
  const [org, examples] = await Promise.all([
    Organization.findById(orgOid).select('name').lean(),
    // The company's tone: its published openings.
    HrmsJobOpening.find({ taskflowOrganizationId: orgOid, published: true, description: { $nin: [null, ''] } }).select('title description').sort({ updatedAt: -1 }).limit(2).lean(),
  ]);
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: FEATURE,
    records: [],
    used: [`The hiring request "${req.title}": team, level, skills and why it is needed`, ...(examples.length ? [`${examples.length} published job description${examples.length === 1 ? '' : 's'}, for the company's tone`] : [])],
    system: `You write job descriptions for ${org?.name ?? 'the company'} from an approved hiring request. Match the tone of the company's existing job descriptions when given.
Return JSON: {"title": string, "summary": string (2-3 sentences), "responsibilities": string[] (4-8), "mustHave": string[] (the skills the request names, as requirements), "niceToHave": string[] (0-5), "description": string (Markdown for the careers page: the summary, then "What you will do", "What you need", "Nice to have", "How we work")}.
Use inclusive, plain language. Do not ask for an age, gender, nationality or years of experience beyond what the level needs, and add no requirement the request does not support. Do not include pay.`,
    user: `Title: ${req.title}
Team: ${req.department || 'not given'}
Level: ${req.level || 'not given'}
Location: ${req.location || 'not given'} · ${req.employmentType}
Skills: ${(req.skills ?? []).join(', ') || 'not given'}
Why it is needed:
${plain(req.justification, 3000) || '(not given)'}

${examples.map((e) => `Existing job description "${e.title}":\n${plain(e.description, 2500)}`).join('\n\n')}`,
    maxTokens: 3000,
  });
  const out = cleanJobDescription(data, req.title);
  await record(actor, 'job_description', { hiringRequestId: req._id, jobId: req.jobId }, ai);
  return { ...out, ai };
}

// ── CV matching ──────────────────────────────────────────────────────────

export type MatchStatus = 'met' | 'partly' | 'unclear' | 'missing';
export interface MatchItem { skill: string; status: MatchStatus; evidence: Array<{ quote: string; from: number; to: number }>; note?: string }
export interface CvMatch { summary: string; mustHave: MatchItem[]; niceToHave: MatchItem[] }

/**
 * Keeps only what the CV shows: each quote must be in the CV word for word, and "met" or "partly" without a quote
 * that is really there becomes "unclear". Every skill the job asks for gets a row, in the job's order.
 */
export function checkMatch(raw: Record<string, unknown>, cv: string, skills: { mustHave: string[]; niceToHave: string[] }): CvMatch {
  const rows = (v: unknown, wanted: string[]): MatchItem[] => {
    const given = (Array.isArray(v) ? v : []).map((x) => (x ?? {}) as Record<string, unknown>);
    return wanted.map((skill) => {
      const r = given.find((g) => String(g.skill ?? '').trim().toLowerCase() === skill.toLowerCase()) ?? {};
      const evidence = (Array.isArray(r.evidence) ? r.evidence : [])
        .map((e) => String(typeof e === 'string' ? e : (e as Record<string, unknown>)?.quote ?? '').trim().slice(0, 400))
        .flatMap((quote) => {
          const at = quote ? locate(cv, quote) : null;
          return at ? [{ quote, ...at }] : [];
        })
        .slice(0, 3);
      let status: MatchStatus = (['met', 'partly', 'missing'] as const).find((s) => s === r.status) ?? 'unclear';
      if ((status === 'met' || status === 'partly') && !evidence.length) status = 'unclear';
      const note = String(r.note ?? '').trim().slice(0, 300) || (status === 'unclear' ? 'No clear evidence in the CV' : undefined);
      return { skill, status, evidence: status === 'missing' ? [] : evidence, ...(note ? { note } : {}) };
    });
  };
  return { summary: String(raw.summary ?? '').trim().slice(0, 1500), mustHave: rows(raw.mustHave, skills.mustHave), niceToHave: rows(raw.niceToHave, skills.niceToHave) };
}

export async function matchCv(actor: AiActor, candidateId: string, reach: Reach): Promise<CvMatch & { removed: string[]; ai: AiNote }> {
  const orgOid = toOrgOid(actor.orgId);
  const c = await loadCandidate(orgOid, candidateId, true);
  await assertCandidateJobInReach(reach, c.jobId);
  const job = await loadJob(orgOid, c.jobId);
  const skills = { mustHave: job.mustHaveSkills ?? [], niceToHave: job.niceToHaveSkills ?? [] };
  if (!skills.mustHave.length) throw new ApiError(400, "Add the job's must-have skills first, so there is something to compare with");
  const source = [c.cvText, c.coverNote].filter((x) => x && x.trim()).join('\n\n');
  if (!source.trim()) throw new ApiError(400, "Add the candidate's CV as text first");
  const cv = anonymise(source, { name: c.name, email: c.email, phone: c.phone }, { header: true });
  const numbered = cv.text.split('\n').map((l, i) => `${String(i + 1).padStart(3, ' ')}| ${l}`).join('\n');
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: FEATURE,
    records: [],
    used: ['The CV, with the name, photo, age, gender, marital status, family, nationality, religion, address and contact details taken out', `The skills "${job.title}" asks for`],
    system: `You help a recruiter sort applications by comparing a CV with a job's skills. You do not decide, rank or recommend rejecting anyone. ${RULES}
For each skill return whether the CV shows it ("met"), shows part of it ("partly") or does not mention it ("missing"), with up to 2 short quotes copied exactly from the CV text (without the line numbers) as evidence.
Return JSON: {"summary": string (2-3 neutral sentences about the fit to the skills), "mustHave": [{"skill": string, "status": "met"|"partly"|"missing", "evidence": string[], "note": string}], "niceToHave": [same]}.`,
    user: `Job: ${job.title}${job.level ? ` (${job.level})` : ''}
Must-have skills: ${JSON.stringify(skills.mustHave)}
Nice-to-have skills: ${JSON.stringify(skills.niceToHave)}

CV (line numbers on the left):
${numbered.slice(0, 40_000)}`,
    maxTokens: 3000,
  });
  const result = checkMatch(data, cv.text, skills);
  await HrmsCandidate.updateOne({ _id: c._id }, { $set: { aiMatch: { at: new Date(), by: actor.userId, ...result, aiActivityId: ai.id } } });
  await record(actor, 'cv_match', { candidateId: c._id, jobId: c.jobId }, ai, cv.removed);
  return { ...result, removed: Object.entries(cv.removed).map(([k, n]) => `${n} ${REMOVED_KINDS[k as keyof typeof REMOVED_KINDS]}`), ai };
}

/** "4 of 5 must-haves shown in the CV": the only order the copilot gives candidates, always with its reasons. */
export function matchCounts(m: { mustHave?: MatchItem[]; niceToHave?: MatchItem[] } | null | undefined) {
  if (!m) return null;
  const shown = (xs: MatchItem[] = []) => xs.filter((x) => x.status === 'met').length;
  return { mustHave: shown(m.mustHave), mustHaveOf: m.mustHave?.length ?? 0, niceToHave: shown(m.niceToHave), niceToHaveOf: m.niceToHave?.length ?? 0 };
}

// ── Interview kit ────────────────────────────────────────────────────────

export interface KitQuestion { skill: string; question: string; goodAnswer: string }

export function cleanKit(raw: Record<string, unknown>, skills: string[]): KitQuestion[] {
  const known = new Map(skills.map((s) => [s.toLowerCase(), s]));
  return (Array.isArray(raw.questions) ? raw.questions : []).slice(0, 15).flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const question = String(r.question ?? '').trim().slice(0, 500);
    if (!question) return [];
    const skill = known.get(String(r.skill ?? '').trim().toLowerCase()) ?? (String(r.skill ?? '').trim().slice(0, 60) || 'General');
    return [{ skill, question, goodAnswer: String(r.goodAnswer ?? '').trim().slice(0, 800) }];
  });
}

export async function draftInterviewKit(actor: AiActor, jobId: string, stage: string, reach: Reach): Promise<{ stage: string; questions: KitQuestion[]; ai: AiNote }> {
  const orgOid = toOrgOid(actor.orgId);
  const job = await loadJob(orgOid, jobId);
  await assertCandidateJobInReach(reach, job._id);
  if (!job.stages.includes(stage)) throw new ApiError(400, 'Unknown stage for this job');
  const skills = [...(job.mustHaveSkills ?? []), ...(job.niceToHaveSkills ?? [])];
  if (!skills.length) throw new ApiError(400, "Add the job's skills first");
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: FEATURE,
    records: [],
    used: [`The title, level, skills and description of "${job.title}"`, `The stage "${stage}"`],
    system: `You prepare structured interview questions for one stage of hiring. ${RULES}
Ask the same questions of every candidate. Questions are about skills and how the person works, at the job's level; never about personal life.
Return JSON: {"questions": [{"skill": one of ${JSON.stringify(skills)} or "General", "question": string, "goodAnswer": string (what a good answer covers, 1-2 sentences)}]} with 5-8 questions suited to the stage.`,
    user: `Job: ${job.title}${job.level ? ` · Level: ${job.level}` : ''}
Stage: ${stage}
Must-have skills: ${(job.mustHaveSkills ?? []).join(', ')}
Nice-to-have skills: ${(job.niceToHaveSkills ?? []).join(', ') || 'none'}
Description:
${plain(job.description, 3000) || '(none)'}`,
    maxTokens: 2500,
  });
  const questions = cleanKit(data, skills);
  await record(actor, 'interview_kit', { jobId: job._id }, ai);
  return { stage, questions, ai };
}

/** The recruiter accepts a kit, as drafted or edited. */
export async function saveInterviewKit(ws: string | null | undefined, jobId: string, stage: string, input: Record<string, unknown>, userId: string, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const job = await loadJob(orgOid, jobId);
  await assertCandidateJobInReach(reach, job._id);
  if (!job.stages.includes(stage)) throw new ApiError(400, 'Unknown stage for this job');
  const questions = cleanKit(input, [...(job.mustHaveSkills ?? []), ...(job.niceToHaveSkills ?? [])]);
  const kits = (job.interviewKits ?? []).filter((k) => k.stage !== stage);
  if (questions.length) kits.push({ stage, questions, updatedAt: new Date(), updatedBy: new mongoose.Types.ObjectId(userId) } as never);
  await HrmsJobOpening.updateOne({ _id: job._id }, { $set: { interviewKits: kits } });
  return kits;
}

// ── Interview notes to feedback ──────────────────────────────────────────

const RECOMMENDATIONS = ['strong_yes', 'yes', 'no', 'strong_no'] as const;
export type Recommendation = (typeof RECOMMENDATIONS)[number];
export interface FeedbackForm { strengths: string[]; concerns: string[]; recommendation: Recommendation | null; rating: number | null; feedback: string }

export function cleanFeedback(raw: Record<string, unknown>): FeedbackForm {
  const rating = Math.round(Number(raw.rating));
  return {
    strengths: strList(raw.strengths, 8),
    concerns: strList(raw.concerns, 8),
    recommendation: RECOMMENDATIONS.find((r) => r === raw.recommendation) ?? null,
    rating: Number.isFinite(rating) && rating >= 1 && rating <= 5 ? rating : null,
    feedback: String(raw.feedback ?? raw.summary ?? '').trim().slice(0, 5000),
  };
}

/** The interviewers on the interview may fill in its feedback; recruiters may too, within their reach. */
async function interviewFor(orgOid: mongoose.Types.ObjectId, candidateId: string, interviewId: string, who: { userId: string; permissions: string[] }, reach: Reach) {
  const c = await loadCandidate(orgOid, candidateId);
  const interview = c.interviews.find((i) => String(i._id) === interviewId);
  if (!interview) throw new ApiError(404, 'Interview not found');
  const onPanel = (interview.interviewerIds ?? []).some((u) => String(u) === who.userId);
  if (!onPanel) {
    if (!userHasPermission(who.permissions, H.RECRUITMENT.MANAGE)) throw new ApiError(404, 'Interview not found');
    await assertCandidateJobInReach(reach, c.jobId);
  }
  return { c, interview };
}

export async function notesToFeedback(actor: AiActor, candidateId: string, interviewId: string, notes: string, reach: Reach): Promise<FeedbackForm & { ai: AiNote }> {
  if (!notes.trim()) throw new ApiError(400, 'Write your interview notes first');
  const orgOid = toOrgOid(actor.orgId);
  const { c } = await interviewFor(orgOid, candidateId, interviewId, actor, reach);
  const job = await loadJob(orgOid, c.jobId);
  const clean = anonymise(notes, { name: c.name, email: c.email, phone: c.phone });
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: FEATURE,
    records: [],
    used: ['Your interview notes, with the name and other personal details taken out', `The skills "${job.title}" asks for`],
    system: `You turn an interviewer's rough notes into a structured feedback form, in the interviewer's own words where you can. ${RULES}
Use only what the notes say. The recommendation reflects the notes; if the notes give no clear view, use null.
Return JSON: {"strengths": string[], "concerns": string[], "recommendation": "strong_yes"|"yes"|"no"|"strong_no"|null, "rating": 1-5 or null, "feedback": string (a short summary, 2-4 sentences)}.`,
    user: `Job: ${job.title}
Skills: ${[...(job.mustHaveSkills ?? []), ...(job.niceToHaveSkills ?? [])].join(', ') || 'not given'}

Notes:
${clean.text.slice(0, 8000)}`,
    maxTokens: 1500,
  });
  const form = cleanFeedback(data);
  await record(actor, 'interview_feedback', { candidateId: c._id, jobId: c.jobId }, ai, clean.removed);
  return { ...form, ai };
}

/** The interviewer confirms the form, as drafted or changed. Only the interview changes; the candidate's stage does not. */
export async function confirmFeedback(ws: string | null | undefined, candidateId: string, interviewId: string, input: Record<string, unknown>, who: { userId: string; permissions: string[] }, reach: Reach) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await interviewFor(orgOid, candidateId, interviewId, who, reach);
  const form = cleanFeedback(input);
  if (!form.recommendation) throw new ApiError(400, 'Choose a recommendation');
  const set: Record<string, unknown> = {
    'interviews.$.strengths': form.strengths,
    'interviews.$.concerns': form.concerns,
    'interviews.$.recommendation': form.recommendation,
    'interviews.$.feedback': form.feedback || undefined,
    'interviews.$.feedbackBy': new mongoose.Types.ObjectId(who.userId),
    'interviews.$.feedbackAt': new Date(),
    'interviews.$.aiAssisted': Boolean(input.aiAssisted),
  };
  if (form.rating) set['interviews.$.rating'] = form.rating;
  await HrmsCandidate.updateOne({ _id: candidateId, taskflowOrganizationId: orgOid, 'interviews._id': interviewId }, { $set: set });
  const c = await loadCandidate(orgOid, candidateId);
  return c.interviews.find((i) => String(i._id) === interviewId);
}
