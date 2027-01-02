import { useCallback, useEffect, useRef, useState } from 'react';
import PhoneField from '../../components/PhoneField';
import { useAuth } from '../../contexts/useAuth';
import { api } from '../../lib/api';
import { canAny } from '../../utils/moduleAccess';
import { CrudPage, SettingsForm, type Row } from '../../components/CrudPage';
import { fmtDate } from '../../components/crudFormat';
import { Field, GhostButton, Modal, PrimaryButton, SectionPage, Select, StatusPill, TextArea, TextInput, inputClass } from '../../components/moduleKit';
import { DRAFT_FIELDS, draftFieldsIn, draftFieldsOut } from './timesheetDraftFields';
import HireModal from './HireModal';
import HolidayImportModal from './HolidayImport';
import OfferModal from './OfferModal';
import { CandidateCopilot, InterviewFeedbackModal, InterviewKitsModal } from './RecruitingCopilot';
import { EvidenceShownPanel, ReviewHelperPanel } from './ReviewHelper';
import { matchLine } from './recruitingFormat';
import type { CvMatch } from '../../lib/api';
import { PersonSelect, toPeople } from '../../components/people';

const H = {
  policy: 'taskflow.hr.policy.manage',
  onboardingRead: 'taskflow.hr.onboarding.read',
  onboardingManage: 'taskflow.hr.onboarding.manage',
  recRead: 'taskflow.hr.recruitment.read',
  recManage: 'taskflow.hr.recruitment.manage',
  apprRead: 'taskflow.hr.appraisal.read',
  apprManage: 'taskflow.hr.appraisal.manage',
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((l, i) => ({ value: String(i), label: l }));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((l, i) => ({ value: String(i + 1), label: l }));

function useList<T = Row>(path: string | null) {
  const { token } = useAuth();
  const [rows, setRows] = useState<T[]>([]);
  const reload = useCallback(() => {
    if (!token || !path) return;
    api.get<T[]>(path, token).then((r) => setRows(Array.isArray(r.data) ? r.data : []));
  }, [token, path]);
  useEffect(reload, [reload]);
  return { rows, reload };
}

// My details modes (AUT-184), one select per detail; stored on the server as one object.
const DETAIL_KEYS = ['phone', 'personalEmail', 'emergencyContact', 'address', 'maritalStatus', 'legalName', 'idNumbers', 'bank'] as const;
const DETAIL_DEFAULTS: Record<(typeof DETAIL_KEYS)[number], string> = { phone: 'direct', personalEmail: 'direct', emergencyContact: 'direct', address: 'approval', maritalStatus: 'approval', legalName: 'approval', idNumbers: 'approval', bank: 'approval' };
const DETAIL_NAMES: Record<(typeof DETAIL_KEYS)[number], string> = { phone: 'phone', personalEmail: 'personal email', emergencyContact: 'emergency contact', address: 'address', maritalStatus: 'marital status', legalName: 'legal name', idNumbers: 'ID numbers', bank: 'bank account' };
const DETAIL_POLICY_FIELDS = DETAIL_KEYS.map((k) => ({
  key: `detailPolicy_${k}`,
  label: `My details: ${DETAIL_NAMES[k]}`,
  type: 'select' as const,
  options: [...(k === 'bank' ? [] : [{ value: 'direct', label: 'People save it themselves' }]), { value: 'approval', label: 'HR approves each change' }, { value: 'hr_only', label: 'Only HR changes it' }],
}));
const detailPolicyIn = (p: unknown) => Object.fromEntries(DETAIL_KEYS.map((k) => [`detailPolicy_${k}`, ((p ?? {}) as Record<string, string>)[k] ?? DETAIL_DEFAULTS[k]]));
const detailPolicyOut = (v: Record<string, unknown>) => {
  const out: Record<string, unknown> = { detailPolicy: Object.fromEntries(DETAIL_KEYS.map((k) => [k, v[`detailPolicy_${k}`] ?? DETAIL_DEFAULTS[k]])) };
  for (const k of DETAIL_KEYS) out[`detailPolicy_${k}`] = undefined;
  return out;
};

// ── Settings ────────────────────────────────────────────────────────────────
export function HrSettingsPage() {
  // Send the next employee number only when it was changed, so saving other settings never trips over a hire made meanwhile.
  const loadedNextNumber = useRef<unknown>(null);
  return (
    <SettingsForm
      title="HR settings"
      subtitle="Work week, leave year, cost basis and approvals — all company specific."
      endpoint="/hrms/settings"
      managePermissions={[H.policy]}
      transformIn={(v) => ((loadedNextNumber.current = v.employeeCodeNextNumber), { ...v, weekendDays: ((v.weekendDays as number[]) ?? []).map(String), leaveYearStartMonth: String(v.leaveYearStartMonth ?? 1), timesheetReminderWeekday: v.timesheetReminderWeekday ?? '', jobChangeNeedsApproval: v.jobChangeNeedsApproval !== false, payEditMode: v.payEditMode ?? 'reason',
        ...draftFieldsIn(v.timesheetDraft),
        // Older settings have no document types yet (AUT-63): start from the same defaults the server uses.
        documentTypes: (v.documentTypes as string[] | undefined)?.length ? v.documentTypes : ['ID proof', 'Passport', 'Visa', 'Signed contract', 'Certificate', 'Other'],
        sensitiveDocumentTypes: v.sensitiveDocumentTypes ?? ['ID proof', 'Passport', 'Visa'],
        documentReminderDays: v.documentReminderDays ?? 30,
        trainingReminderDays: v.trainingReminderDays ?? 14,
        // Older settings have none yet (AUT-65): the server's defaults.
        warningLevels: (v.warningLevels as string[] | undefined)?.length ? v.warningLevels : ['Verbal warning', 'Written warning', 'Final written warning'],
        grievanceCategories: v.grievanceCategories ?? ['Workplace conduct', 'Harassment', 'Pay and benefits', 'Working conditions', 'Other'],
        ...detailPolicyIn(v.detailPolicy), bankChangeFlagDays: v.bankChangeFlagDays ?? 5, candidateRetentionDays: v.candidateRetentionDays ?? '' })}
      transformOut={(v) => ({
        ...v,
        timesheetDraft: draftFieldsOut(v),
        weekendDays: ((v.weekendDays as string[]) ?? []).map(Number),
        leaveYearStartMonth: Number(v.leaveYearStartMonth) || 1,
        timesheetReminderWeekday: v.timesheetReminderWeekday === '' || v.timesheetReminderWeekday == null ? null : Number(v.timesheetReminderWeekday),
        employeeCodeDigits: Number(v.employeeCodeDigits) || 4,
        punchGraceMinutes: v.punchGraceMinutes === '' || v.punchGraceMinutes == null ? undefined : Number(v.punchGraceMinutes),
        correctionWindowDays: v.correctionWindowDays === '' || v.correctionWindowDays == null ? undefined : Number(v.correctionWindowDays),
        wfhDaysPerMonth: v.wfhDaysPerMonth === '' || v.wfhDaysPerMonth == null ? null : Number(v.wfhDaysPerMonth),
        ...detailPolicyOut(v),
        bankChangeFlagDays: v.bankChangeFlagDays === '' || v.bankChangeFlagDays == null ? undefined : Number(v.bankChangeFlagDays),
        candidateRetentionDays: v.candidateRetentionDays === '' || v.candidateRetentionDays == null ? null : Number(v.candidateRetentionDays),
        employeeCodeNextNumber:
          v.employeeCodeNextNumber === '' || v.employeeCodeNextNumber == null || Number(v.employeeCodeNextNumber) === Number(loadedNextNumber.current)
            ? undefined
            : Number(v.employeeCodeNextNumber),
      })}
      fields={[
        { key: 'weekendDays', label: 'Weekend days', type: 'multiselect', options: WEEKDAYS },
        { key: 'leaveYearStartMonth', label: 'Leave year starts', type: 'select', options: MONTHS },
        { key: 'standardHoursPerDay', label: 'Standard hours per day', type: 'number' },
        { key: 'expectedWeeklyHours', label: 'Expected weekly hours (timesheets)', type: 'number' },
        { key: 'workingDaysPerYear', label: 'Working days per year (cost rate basis)', type: 'number' },
        { key: 'timesheetReminderWeekday', label: 'Timesheet reminder day', type: 'select', options: WEEKDAYS, help: 'Leave blank to disable reminders.' },
        ...DRAFT_FIELDS,
        { key: 'recruitmentStages', label: 'Default recruitment stages', type: 'list', help: 'Comma separated, in order. The last one is treated as hired.' },
        { key: 'candidateRetentionDays', label: 'Keep rejected and withdrawn applications (days)', type: 'number', help: 'After this many days, closed applications and their CV files are deleted. 30 to 3650; leave blank to keep them.' },
        { key: 'punchGraceMinutes', label: 'Clock-in grace (minutes)', type: 'number', help: 'How late someone can clock in, or how early they can clock out, before the day is flagged.' },
        { key: 'defaultStartTime', label: 'Default workday start (HH:MM)', type: 'text', help: 'For people without a shift, e.g. 09:00. Leave blank to flag late arrivals only against shifts.' },
        { key: 'defaultEndTime', label: 'Default workday end (HH:MM)', type: 'text', help: 'For people without a shift, e.g. 17:30.' },
        // Attendance corrections and work from home from Me (AUT-183).
        { key: 'correctionWindowDays', label: 'Attendance corrections: days back', type: 'number', help: 'How many days back people can ask to correct their attendance from Me.' },
        { key: 'correctionsInClosedMonths', label: 'Corrections in closed payroll months', type: 'checkbox', placeholder: 'Allow asking to correct a day whose payroll is closed; HR with payroll rights approves it, and the difference goes into the next run' },
        { key: 'attendanceRequestsNeedHr', label: 'HR approves after the manager', type: 'checkbox', placeholder: 'Corrections and work-from-home requests go to HR after the manager approves' },
        { key: 'wfhDaysPerMonth', label: 'Work-from-home days a month', type: 'number', help: 'Most days one person can ask for in a month. Leave empty for no limit.' },
        // My details in Me (AUT-184): per detail, whether people save it themselves, HR approves it, or only HR changes it.
        ...DETAIL_POLICY_FIELDS,
        { key: 'bankChangeFlagDays', label: 'Flag bank changes close to payroll (days)', type: 'number', help: 'A bank change asked for this many days before the month ends, or while a payroll run is open, is flagged for HR. 0 flags only open runs.' },
        { key: 'probationMonths', label: 'Probation length (months)', type: 'number', help: 'Default for people put on probation; 0 = no default end date. Each person’s end date can be changed on their record.' },
        {
          key: 'documentTypes',
          label: 'Employee document types',
          type: 'list',
          help: 'Comma separated, e.g. ID proof, Passport, Visa, Signed contract, Certificate. HR picks one when uploading or asking for a document.',
        },
        {
          key: 'sensitiveDocumentTypes',
          label: 'Sensitive document types',
          type: 'list',
          help: 'Comma separated, from the types above. Only people with the sensitive documents permission (and the employee) see these.',
        },
        { key: 'warningLevels', label: 'Warning levels', type: 'list', help: 'Comma separated, mildest first, e.g. Verbal warning, Written warning, Final written warning.' },
        { key: 'grievanceCategories', label: 'Grievance categories', type: 'list', help: 'Comma separated. People pick one when raising a grievance.' },
        { key: 'trainingReminderDays', label: 'Training reminder (days before)', type: 'number', help: 'People are reminded this many days before a training is due or a completion expires, then weekly while it is late. Managers hear about late mandatory ones.' },
        { key: 'documentReminderDays', label: 'Document expiry reminder (days before)', type: 'number', help: 'The employee and HR are reminded this many days before a document expires, and again when it has.' },
        { key: 'probationReminderDays', label: 'Probation reminder (days before the end)', type: 'number', help: 'The manager and HR are reminded this many days before probation ends, then weekly while it is overdue.' },
        {
          key: 'payEditMode',
          label: 'Pay edits on an employee record',
          type: 'select',
          options: [
            { value: 'reason', label: 'Allowed, with a reason (kept in salary history)' },
            { value: 'job_change', label: 'Only through a job change (approved)' },
          ],
          help: 'Every change to CTC or hourly cost goes in the salary history either way. Hourly cost can always be edited with a reason.',
        },
        { key: 'jobChangeNeedsApproval', label: 'Job changes need a second approver', type: 'checkbox', placeholder: 'Promotions, transfers and pay changes are approved by someone other than who proposed them' },
        { key: 'employeeCodePrefix', label: 'Employee code prefix', type: 'text', help: 'Put before each automatic employee code, e.g. EMP- or ACME/. Up to 20 letters, digits, or - _ / . Leave blank for numbers only.' },
        { key: 'employeeCodeDigits', label: 'Employee code digits', type: 'number', help: 'The number is padded with zeros to this many digits (1 to 9). 4 gives EMP-0042.' },
        { key: 'employeeCodeNextNumber', label: 'Next employee number', type: 'number', help: 'Used by the next automatic code. It can be moved forward but never back, so a code is never given out twice, even after a deletion.' },
        { key: 'employeeCodePreview', label: 'Next automatic code', type: 'text', help: 'Shown for reference. Reload the page after saving to see it change.' },
        { key: 'levels', label: 'Levels', type: 'list', help: 'Seniority levels, most junior first (e.g. Intern, Junior, Senior, Lead). Set on each employee; team & level rules can use them.' },
        { key: 'leaveApproverUserIds', label: 'Fallback leave approvers', type: 'multiselect', optionsFrom: { endpoint: '/core/people' }, help: "Used when an employee has no manager linked to a user account." },
        { key: 'requireAcceptedOffer', label: 'Hiring needs an accepted offer', type: 'checkbox', placeholder: 'A candidate can be hired only after accepting an offer online' },
        { key: 'aiRecruitingNotice', label: 'Tell candidates AI assists', type: 'checkbox', placeholder: 'The careers page says AI helps recruiters read applications, and that people make every decision' },
        { key: 'offerLetterTemplate', label: 'Offer letter template', type: 'textarea', help: 'Filled in for each offer: {{name}}, {{designation}}, {{ctc}}, {{currency}}, {{joiningDate}}, {{expiresAt}}, {{company}}. Leave blank for a simple default.' },
        { key: 'careersPageEnabled', label: 'Public careers page', type: 'checkbox', placeholder: 'List openings marked "Show on the careers page" and accept applications' },
        { key: 'careersIntro', label: 'Careers page introduction', type: 'textarea', help: 'Shown above the openings. Your careers page address is shown below once saved.' },
        { key: 'careersUrl', label: 'Careers page address', type: 'text', help: 'Share this link. It works while the careers page is on.' },
      ]}
    >
      <PeopleAnalyticsPrivacy />
      <JobTitlesInUse />
    </SettingsForm>
  );
}

/**
 * The smallest group people analytics will show (AUT-444). Smaller groups are folded together or left out, so
 * nobody can be picked out. People who manage HR policies change it; HR dashboard readers see it.
 */
function PeopleAnalyticsPrivacy() {
  const { token, user } = useAuth();
  const canSee = canAny(user, H.policy, 'taskflow.hr.dashboard.read');
  const canEdit = canAny(user, H.policy);
  const [saved, setSaved] = useState<number | null>(null);
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token || !canSee) return;
    api.get<{ minGroupSize: number }>('/hrms/privacy-settings', token).then((r) => {
      if (r.success && r.data) {
        setSaved(r.data.minGroupSize);
        setValue(String(r.data.minGroupSize));
      }
    });
  }, [token, canSee]);
  if (!canSee || saved === null) return null;
  const save = async () => {
    if (!token) return;
    setBusy(true);
    const r = await api.put<{ minGroupSize: number }>('/hrms/privacy-settings', { minGroupSize: Number(value) }, token);
    setBusy(false);
    if (!r.success || !r.data) return setNote(r.message ?? 'Could not save the group size');
    setSaved(r.data.minGroupSize);
    setValue(String(r.data.minGroupSize));
    setNote(`Saved. People analytics now show only groups of ${r.data.minGroupSize} or more.`);
  };
  return (
    <div className="mt-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-2">
      <h2 className="text-sm font-semibold">People analytics privacy</h2>
      <p className="text-xs text-[color:var(--text-muted)]">
        Analytics such as diversity only show a group when it has at least this many people. Smaller groups are counted together, or left out when even that is too small, so no one can be picked out. 3 to 50.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-[color:var(--text-muted)]">
          Smallest group shown
          <TextInput type="number" min={3} max={50} step={1} value={value} disabled={!canEdit} onChange={(e) => setValue(e.target.value)} className="block w-28" aria-label="Smallest group shown" />
        </label>
        {canEdit && (
          <PrimaryButton type="button" disabled={busy || value === String(saved)} onClick={() => void save()}>
            Save
          </PrimaryButton>
        )}
      </div>
      {!canEdit && <p className="text-xs text-[color:var(--text-muted)]">Only people who manage HR policies can change it.</p>}
      {note && <p className="text-xs">{note}</p>}
    </div>
  );
}

type TitleInUse = { title: string; employees: number; openings: number; offers: number; standard: boolean; looksLike: string };

/** Job titles in use (AUT-265): how many people, openings and offers use each, and joining similar ones. */
function JobTitlesInUse() {
  const { token, user } = useAuth();
  const [rows, setRows] = useState<TitleInUse[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [into, setInto] = useState('');
  const [note, setNote] = useState('');
  const canJoin = canAny(user, H.policy, 'taskflow.hr.employee.update');
  const load = useCallback(() => {
    if (!token || !canJoin) return;
    api.get<TitleInUse[]>('/hrms/job-titles', token).then((r) => setRows(r.success && Array.isArray(r.data) ? r.data : []));
  }, [token, canJoin]);
  useEffect(load, [load]);
  if (!rows?.length) return null;
  const join = async () => {
    if (!token || !into.trim() || !picked.size) return;
    const r = await api.post<{ employees: number; history: number; openings: number; offers: number }>('/hrms/job-titles/join', { from: [...picked], into: into.trim() }, token);
    if (!r.success || !r.data) return setNote(r.message ?? 'Could not join the titles');
    setNote(`Joined into ${into.trim()}: ${r.data.employees} employees, ${r.data.openings} openings and ${r.data.offers} offers updated. Job history now reads the same way.`);
    setPicked(new Set());
    setInto('');
    load();
  };
  return (
    <div className="mt-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-2">
      <h2 className="text-sm font-semibold">Job titles in use</h2>
      <p className="text-xs text-[color:var(--text-muted)]">Titles are suggestions only and never give access. Tick titles that mean the same job, choose the one to keep, and join them: employees, their job history, open openings and live offers are updated.</p>
      <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
        {rows.map((t) => (
          <li key={t.title} className="flex items-center justify-between gap-2 py-1.5">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={picked.has(t.title)}
                onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(t.title)) n.delete(t.title); else n.add(t.title); return n; })}
              />
              {t.title} {t.standard && <StatusPill label="standard" tone="blue" />}
            </label>
            <span className="text-xs text-[color:var(--text-muted)]">{[t.employees && `${t.employees} employees`, t.openings && `${t.openings} openings`, t.offers && `${t.offers} offers`].filter(Boolean).join(' · ')}</span>
          </li>
        ))}
      </ul>
      {picked.size > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={into} onChange={(e) => setInto(e.target.value)} className="w-64">
            <option value="">Keep which title?</option>
            {[...picked].map((t) => <option key={t}>{t}</option>)}
          </Select>
          <PrimaryButton disabled={!into} onClick={join}>Join {picked.size} titles</PrimaryButton>
        </div>
      )}
      {note && <p className="text-xs text-emerald-600">{note}</p>}
    </div>
  );
}

// ── Leave types & holidays ──────────────────────────────────────────────────
export function HrLeaveTypesPage() {
  const { token } = useAuth();
  return (
    <CrudPage
      title="Leave types"
      subtitle="Define your own leave policy: allowance, accrual and carry-forward per type."
      endpoint="/hrms/leave-types"
      managePermissions={[H.policy]}
      allowDelete={false}
      createLabel="New leave type"
      toolbar={
        canAny(useAuth().user, H.policy) ? (
          <GhostButton
            onClick={async () => {
              const year = Number(prompt('Carry forward balances from year:', String(new Date().getFullYear() - 1)));
              if (!year || !token) return;
              const r = await api.post('/hrms/leave/carry-forward', { fromYear: year }, token);
              alert(r.success ? 'Balances carried forward.' : r.message);
            }}
          >
            Year-end carry forward
          </GhostButton>
        ) : null
      }
      columns={[
        { header: 'Name', render: (r) => <span className="flex items-center gap-2"><span className="h-2 w-2 rounded-full" style={{ background: String(r.color || 'var(--accent)') }} />{String(r.name)}</span> },
        { header: 'Code', render: (r) => String(r.code) },
        { header: 'Paid', render: (r) => (r.paid ? 'Yes' : 'No') },
        { header: 'Allowance', render: (r) => (r.compOff ? `Comp-off · ${Number(r.compOffExpiryDays) ? `expires after ${r.compOffExpiryDays} days` : 'never expires'}` : `${r.annualAllowance}/yr · ${r.accrual}`) },
        { header: 'Carry fwd max', render: (r) => String(r.carryForwardMax ?? 0) },
        { header: 'Encashable', render: (r) => (r.encashable ? (r.encashMaxDays != null && r.encashMaxDays !== '' ? `Up to ${r.encashMaxDays} days` : 'Yes') : 'No') },
        { header: 'Status', render: (r) => <StatusPill label={r.active ? 'active' : 'inactive'} tone={r.active ? 'green' : 'slate'} /> },
      ]}
      fields={[
        { key: 'name', label: 'Name', required: true },
        { key: 'code', label: 'Code', required: true, placeholder: 'e.g. annual' },
        { key: 'paid', label: 'Paid leave', type: 'checkbox', defaultValue: true, placeholder: 'Paid (unpaid leave reduces payroll)' },
        { key: 'annualAllowance', label: 'Days per year', type: 'number', defaultValue: 12 },
        { key: 'accrual', label: 'Accrual', type: 'select', options: [{ value: 'yearly', label: 'Full allowance at start of year' }, { value: 'monthly', label: 'Monthly accrual' }], defaultValue: 'yearly' },
        { key: 'carryForwardMax', label: 'Max days carried forward', type: 'number', defaultValue: 0 },
        { key: 'allowNegative', label: 'Allow negative balance', type: 'checkbox' },
        {
          key: 'compOff',
          label: 'Comp-off',
          type: 'checkbox',
          placeholder: 'Earned by working weekends and holidays: approved comp-off claims add to it, with no yearly allowance or carry forward',
        },
        { key: 'compOffExpiryDays', label: 'Comp-off expires after (days)', type: 'number', defaultValue: 90, help: 'Counted from the day worked. 0 = never expires. Only used for a comp-off type.' },
        // Full and final settlement (AUT-182).
        { key: 'encashable', label: 'Encashable', type: 'checkbox', placeholder: 'Unused days are paid out in a leaver\'s full and final settlement' },
        { key: 'encashMaxDays', label: 'Most days paid out on leaving', type: 'number', help: 'Empty pays out every unused day. Only used when the type is encashable.' },
        { key: 'color', label: 'Colour', type: 'color', defaultValue: '#6366f1' },
        { key: 'active', label: 'Active', type: 'checkbox', defaultValue: true },
      ]}
    />
  );
}

export function HrHolidaysPage() {
  const { user } = useAuth();
  const [year, setYear] = useState(new Date().getFullYear());
  const [importing, setImporting] = useState(false);
  const [reload, setReload] = useState(0);
  return (
    <>
      <CrudPage
        key={reload}
        title="Holidays"
        subtitle="Public / company holidays are excluded from leave day counts."
        endpoint="/hrms/holidays"
        listEndpoint={`/hrms/holidays?year=${year}`}
        managePermissions={[H.policy]}
        createLabel="Add holiday"
        toolbar={
          <>
            <Select value={String(year)} onChange={(e) => setYear(Number(e.target.value))} className="w-28">
              {[-1, 0, 1].map((d) => (
                <option key={d}>{new Date().getFullYear() + d}</option>
              ))}
            </Select>
            {canAny(user, H.policy) && <GhostButton onClick={() => setImporting(true)}>Import holidays</GhostButton>}
          </>
        }
        columns={[
          { header: 'Date', render: (r) => fmtDate(r.date) },
          {
            header: 'Name',
            render: (r) => (
              <>
                {String(r.name)} {r.toBeConfirmed ? <StatusPill label="date to be confirmed" tone="amber" /> : null}
              </>
            ),
          },
          { header: 'Optional', render: (r) => (r.optional ? 'Yes' : 'No') },
          { header: 'Location', render: (r) => String(r.location || '—') },
        ]}
        fields={[
          { key: 'date', label: 'Date', type: 'date', required: true },
          { key: 'name', label: 'Name', required: true },
          { key: 'optional', label: 'Optional holiday', type: 'checkbox' },
          { key: 'toBeConfirmed', label: 'Date to be confirmed (follows the moon or is announced later)', type: 'checkbox' },
          { key: 'location', label: 'Location (blank = all)' },
        ]}
      />
      {importing && <HolidayImportModal year={year} onClose={() => setImporting(false)} onDone={() => setReload((n) => n + 1)} />}
    </>
  );
}

// ── Onboarding / offboarding ─────────────────────────────────────────────────
export function HrOnboardingPage() {
  const { token, user } = useAuth();
  const manage = canAny(user, H.onboardingManage);
  const templates = useList(manage || canAny(user, H.onboardingRead) ? '/hrms/checklist-templates' : null);
  const [status, setStatus] = useState('open');
  const checklists = useList(`/hrms/checklists?status=${status}`);
  const employees = useList(manage ? '/hrms/employees' : null);
  const [tpl, setTpl] = useState<Row | null>(null);
  const [start, setStart] = useState<Row | null>(null);

  const saveTpl = async () => {
    if (!token || !tpl) return;
    const body = { ...tpl, tasks: ((tpl.tasks as Row[]) ?? []).filter((t) => String(t.title ?? '').trim()) };
    const r = tpl._id ? await api.patch(`/hrms/checklist-templates/${tpl._id}`, body, token) : await api.post('/hrms/checklist-templates', body, token);
    if (!r.success) return alert(r.message);
    setTpl(null);
    templates.reload();
  };
  const startChecklist = async () => {
    if (!token || !start) return;
    const r = await api.post('/hrms/checklists', start, token);
    if (!r.success) return alert(r.message);
    setStart(null);
    checklists.reload();
  };
  const toggle = async (c: Row, t: Row) => {
    if (!token) return;
    const r = await api.patch(`/hrms/checklists/${c._id}/tasks/${t._id}`, { done: !t.done }, token);
    if (!r.success) alert(r.message);
    checklists.reload();
  };
  const tasks = (tpl?.tasks as Row[]) ?? [];
  return (
    <SectionPage
      title="Onboarding & offboarding"
      subtitle="Reusable checklists. Tasks are assigned to HR, the manager, the employee or a specific person."
      toolbar={
        manage && (
          <>
            <GhostButton onClick={() => setTpl({ name: '', kind: 'onboarding', tasks: [{ title: '', assignTo: 'hr', dueOffsetDays: 0 }] })}>New template</GhostButton>
            <PrimaryButton onClick={() => setStart({ employeeId: '', templateId: templates.rows[0]?._id, startDate: new Date().toISOString().slice(0, 10) })}>Start checklist</PrimaryButton>
          </>
        )
      }
    >
      {manage && templates.rows.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {templates.rows.map((t) => (
            <button key={String(t._id)} onClick={() => setTpl(t)} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-3 py-2 text-left text-sm hover:border-[color:var(--accent)]/40">
              <div className="font-medium">{String(t.name)}</div>
              <div className="text-[11px] text-[color:var(--text-muted)]">
                {String(t.kind)} · {((t.tasks as Row[]) ?? []).length} tasks
              </div>
            </button>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        {['open', 'completed'].map((s) => (
          <button key={s} onClick={() => setStatus(s)} className={`text-sm px-3 py-1 rounded-full border ${status === s ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10' : 'border-[color:var(--border-subtle)]'}`}>
            {s}
          </button>
        ))}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {checklists.rows.map((c) => {
          const list = (c.tasks as Row[]) ?? [];
          const done = list.filter((t) => t.done).length;
          return (
            <div key={String(c._id)} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div>
                  <div className="font-semibold text-sm">{String((c.employeeId as Row)?.name ?? '—')}</div>
                  <div className="text-[11px] text-[color:var(--text-muted)]">
                    {String(c.name)} · starts {fmtDate(c.startDate)}
                  </div>
                </div>
                <StatusPill label={`${done}/${list.length}`} tone={done === list.length ? 'green' : 'amber'} />
              </div>
              <ul className="space-y-1">
                {list.map((t) => (
                  <li key={String(t._id)} className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={Boolean(t.done)} onChange={() => toggle(c, t)} className="mt-1" />
                    <div className={t.done ? 'line-through text-[color:var(--text-muted)]' : ''}>
                      {String(t.title)}
                      {Boolean(t.needsAssetsReturned) && !t.done && <span className="ml-2 text-[11px] text-amber-600">after all assets are returned</span>}
                      <span className="ml-2 text-[11px] text-[color:var(--text-muted)]">
                        {(t.assigneeId as Row)?.name ? String((t.assigneeId as Row).name) : ''} {t.dueDate ? `· due ${fmtDate(t.dueDate)}` : ''}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
        {checklists.rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No {status} checklists.</p>}
      </div>

      {tpl && (
        <Modal
          wide
          title={tpl._id ? 'Edit template' : 'New template'}
          onClose={() => setTpl(null)}
          footer={
            <>
              <GhostButton onClick={() => setTpl(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={saveTpl}>Save</PrimaryButton>
            </>
          }
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label="Name">
              <TextInput value={String(tpl.name ?? '')} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} />
            </Field>
            <Field label="Kind">
              <Select value={String(tpl.kind)} onChange={(e) => setTpl({ ...tpl, kind: e.target.value })}>
                <option value="onboarding">Onboarding</option>
                <option value="offboarding">Offboarding</option>
              </Select>
            </Field>
          </div>
          <Field label="Tasks">
            <div className="space-y-2">
              {tasks.map((t, i) => {
                const upd = (patch: Row) => setTpl({ ...tpl, tasks: tasks.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                return (
                  <div key={i} className="grid grid-cols-[1fr_9rem_5rem_auto] items-center gap-2">
                    <TextInput placeholder="Task" value={String(t.title ?? '')} onChange={(e) => upd({ title: e.target.value })} />
                    <Select value={String(t.assignTo ?? 'hr')} onChange={(e) => upd({ assignTo: e.target.value })}>
                      <option value="hr">HR</option>
                      <option value="manager">Manager</option>
                      <option value="employee">Employee</option>
                    </Select>
                    <TextInput type="number" title="Due (days from start, negative = before)" value={String(t.dueOffsetDays ?? 0)} onChange={(e) => upd({ dueOffsetDays: Number(e.target.value) })} />
                    <button className="text-rose-500 text-sm" onClick={() => setTpl({ ...tpl, tasks: tasks.filter((_, j) => j !== i) })}>
                      ✕
                    </button>
                    {tpl.kind === 'offboarding' && (
                      <label className="col-span-4 flex items-center gap-2 text-xs text-[color:var(--text-muted)]">
                        <input type="checkbox" checked={Boolean(t.needsAssetsReturned)} onChange={(e) => upd({ needsAssetsReturned: e.target.checked })} />
                        Can only be ticked once all company assets are returned
                      </label>
                    )}
                  </div>
                );
              })}
              <GhostButton onClick={() => setTpl({ ...tpl, tasks: [...tasks, { title: '', assignTo: 'hr', dueOffsetDays: 0 }] })}>+ Task</GhostButton>
            </div>
          </Field>
        </Modal>
      )}
      {start && (
        <Modal
          title="Start checklist"
          onClose={() => setStart(null)}
          footer={
            <>
              <GhostButton onClick={() => setStart(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={startChecklist}>Start</PrimaryButton>
            </>
          }
        >
          <Field label="Employee">
            <PersonSelect
              value={String(start.employeeId ?? '')}
              onChange={(v) => setStart({ ...start, employeeId: v })}
              people={toPeople(employees.rows)}
              placeholder="Search employee…"
              aria-label="Employee"
            />
          </Field>
          <Field label="Template">
            <Select value={String(start.templateId ?? '')} onChange={(e) => setStart({ ...start, templateId: e.target.value })}>
              {templates.rows.map((t) => (
                <option key={String(t._id)} value={String(t._id)}>
                  {String(t.name)} ({String(t.kind)})
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Start / last day">
            <TextInput type="date" value={String(start.startDate)} onChange={(e) => setStart({ ...start, startDate: e.target.value })} />
          </Field>
        </Modal>
      )}
    </SectionPage>
  );
}

// ── Recruitment ──────────────────────────────────────────────────────────────
export function HrRecruitmentPage() {
  const { token, user } = useAuth();
  const manage = canAny(user, H.recManage);
  const jobs = useList('/hrms/jobs');
  const [jobId, setJobId] = useState<string>('');
  const job = jobs.rows.find((j) => j._id === jobId) ?? jobs.rows[0];
  const candidates = useList(job ? `/hrms/jobs/${job._id}/candidates` : null);
  const [editJob, setEditJob] = useState<Row | null>(null);
  const [cand, setCand] = useState<Row | null>(null);
  const [interview, setInterview] = useState<Row | null>(null);
  const [hiring, setHiring] = useState<Row | null>(null);
  const [offering, setOffering] = useState<Row | null>(null);
  const [feedbackFor, setFeedbackFor] = useState<{ candidateId: string; interview: Row } | null>(null);
  const [kitsOpen, setKitsOpen] = useState(false);
  const stages = ((job?.stages as string[]) ?? []).length ? (job!.stages as string[]) : ['Applied', 'Screening', 'Interview', 'Offer', 'Hired'];

  const save = async (path: string, body: Row, id?: unknown) => {
    if (!token) return false;
    // Send ids, not populated objects; interviews have their own endpoint.
    const clean = Object.fromEntries(
      Object.entries(body)
        .filter(([k]) => !['interviews', '_id', 'createdAt', 'updatedAt', '__v'].includes(k))
        .map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) && '_id' in (v as Row) ? (v as Row)._id : v])
    );
    const r = id ? await api.patch(`${path}/${id}`, clean, token) : await api.post(path, clean, token);
    if (!r.success) alert(r.message);
    return r.success;
  };
  const move = async (c: Row, stage: string) => {
    if (await save('/hrms/candidates', { stage }, c._id)) candidates.reload();
  };
  // AUT-372: remove a candidate with their CV, for example when they ask to be removed.
  const removeCandidate = async (c: Row) => {
    if (!token) return;
    if (!window.confirm(`Delete ${String(c.name)}? Their details, CV file, interviews and offers are removed for good.`)) return;
    const r = await api.delete(`/hrms/candidates/${String(c._id)}`, token);
    if (!r.success) return void alert(r.message);
    candidates.reload();
  };
  const closed = candidates.rows.filter((c) => c.status === 'rejected' || c.status === 'withdrawn');
  return (
    <SectionPage
      title="Recruitment"
      subtitle="Job openings and a candidate pipeline with your own stages."
      toolbar={
        manage && (
          <>
            <GhostButton onClick={() => setEditJob({ title: '', status: 'open', openings: 1, stages: [] })}>New opening</GhostButton>
            {job && <GhostButton onClick={() => setKitsOpen(true)}>Interview kits</GhostButton>}
            {job && <PrimaryButton onClick={() => setCand({ jobId: job._id, name: '', email: '', stage: stages[0] })}>Add candidate</PrimaryButton>}
          </>
        )
      }
    >
      <div className="flex flex-wrap gap-2">
        {jobs.rows.map((j) => (
          <button
            key={String(j._id)}
            onClick={() => setJobId(String(j._id))}
            onDoubleClick={() => manage && setEditJob(j)}
            title={manage ? 'Double-click to edit' : undefined}
            className={`rounded-xl border px-3 py-2 text-left text-sm ${job?._id === j._id ? 'border-[color:var(--accent)] bg-[color:var(--accent)]/10' : 'border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]'}`}
          >
            <div className="font-medium">{String(j.title)}</div>
            <div className="text-[11px] text-[color:var(--text-muted)]">
              {String(j.department ?? '')} · {String(j.status)}
            </div>
          </button>
        ))}
        {jobs.rows.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No openings yet.</p>}
      </div>
      {job && (
        <div className="flex gap-3 overflow-x-auto pb-2">
          {stages.map((s) => (
            <div key={s} className="min-w-[14rem] flex-1 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3 space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">
                {s} · {candidates.rows.filter((c) => c.stage === s && c.status === 'active').length}
              </div>
              {candidates.rows
                .filter((c) => c.stage === s && c.status === 'active')
                .map((c) => (
                  <div key={String(c._id)} className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] p-2.5 text-sm space-y-1">
                    <div className="font-medium cursor-pointer" onClick={() => setCand(c)}>
                      {String(c.name)}
                    </div>
                    <div className="text-[11px] text-[color:var(--text-muted)]">{String(c.email ?? '')}</div>
                    {matchLine(c.aiMatch as CvMatch | undefined) && <div className="text-[11px] text-[color:var(--text-muted)]" title="From the CV comparison: an aid, not a decision">{matchLine(c.aiMatch as CvMatch | undefined)}</div>}
                    {((c.interviews as Row[]) ?? []).length > 0 && (
                      <div className="text-[11px]">
                        {((c.interviews as Row[]) ?? []).length} interview(s) · avg{' '}
                        {(((c.interviews as Row[]) ?? []).reduce((a, i) => a + Number(i.rating ?? 0), 0) / Math.max(1, ((c.interviews as Row[]) ?? []).filter((i) => i.rating).length)).toFixed(1)}
                      </div>
                    )}
                    {manage && (
                      <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                        <Select value={s} onChange={(e) => move(c, e.target.value)} className="!py-0.5 !text-[11px] w-auto">
                          {stages.map((x) => (
                            <option key={x}>{x}</option>
                          ))}
                        </Select>
                        <button className="text-[color:var(--accent)]" onClick={() => setInterview({ candidateId: c._id, at: '', rating: '', feedback: '', recommendation: '' })}>
                          + Interview
                        </button>
                        <button className="text-[color:var(--accent)]" onClick={() => setOffering(c)}>
                          Offer
                        </button>
                        <button className="text-emerald-600" onClick={() => setHiring(c)}>
                          Hire
                        </button>
                        <button className="text-rose-500" onClick={async () => (await save('/hrms/candidates', { status: 'rejected', rejectionReason: prompt('Reason?') ?? '' }, c._id)) && candidates.reload()}>
                          Reject
                        </button>
                        <button className="text-[color:var(--text-muted)]" onClick={() => void removeCandidate(c)}>
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                ))}
            </div>
          ))}
        </div>
      )}
      {job && closed.length > 0 && (
        <details className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3 text-sm">
          <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">Closed applications · {closed.length}</summary>
          <ul className="mt-2 divide-y divide-[color:var(--border-subtle)]">
            {closed.map((c) => (
              <li key={String(c._id)} className="flex items-center justify-between gap-2 py-1.5">
                <span className="min-w-0 truncate">
                  <span className="font-medium">{String(c.name)}</span>
                  <span className="ml-2 text-[11px] capitalize text-[color:var(--text-muted)]">
                    {String(c.status)}
                    {c.rejectionReason ? ` · ${String(c.rejectionReason)}` : ''}
                  </span>
                </span>
                {manage && (
                  <span className="flex shrink-0 gap-3 text-[11px]">
                    <button className="text-[color:var(--accent)]" onClick={async () => (await save('/hrms/candidates', { status: 'active' }, c._id)) && candidates.reload()}>
                      Reopen
                    </button>
                    <button className="text-rose-500" onClick={() => void removeCandidate(c)}>
                      Delete
                    </button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {editJob && (
        <Modal
          title={editJob._id ? 'Edit opening' : 'New opening'}
          onClose={() => setEditJob(null)}
          footer={
            <>
              <GhostButton onClick={() => setEditJob(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={async () => (await save('/hrms/jobs', editJob, editJob._id)) && (setEditJob(null), jobs.reload())}>Save</PrimaryButton>
            </>
          }
        >
          <Field label="Title">
            <TextInput value={String(editJob.title ?? '')} onChange={(e) => setEditJob({ ...editJob, title: e.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Department">
              <TextInput value={String(editJob.department ?? '')} onChange={(e) => setEditJob({ ...editJob, department: e.target.value })} />
            </Field>
            <Field label="Location">
              <TextInput value={String(editJob.location ?? '')} onChange={(e) => setEditJob({ ...editJob, location: e.target.value })} />
            </Field>
            <Field label={editJob.filled != null ? `Openings (${String(editJob.filled)} filled)` : 'Openings'}>
              <TextInput type="number" min={1} value={String(editJob.openings ?? 1)} onChange={(e) => setEditJob({ ...editJob, openings: Number(e.target.value) })} />
            </Field>
            <Field label="Status">
              <Select value={String(editJob.status)} onChange={(e) => setEditJob({ ...editJob, status: e.target.value })}>
                {['draft', 'open', 'on_hold', 'closed'].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </Select>
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={Boolean(editJob.published)} onChange={(e) => setEditJob({ ...editJob, published: e.target.checked })} />
            Show on the public careers page while open
          </label>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Level">
              <TextInput value={String(editJob.level ?? '')} onChange={(e) => setEditJob({ ...editJob, level: e.target.value })} />
            </Field>
            <Field label="Must-have skills (comma separated)">
              <TextInput value={((editJob.mustHaveSkills as string[]) ?? []).join(', ')} onChange={(e) => setEditJob({ ...editJob, mustHaveSkills: e.target.value.split(',').map((x) => x.trim()) })} />
            </Field>
            <Field label="Nice-to-have skills (comma separated)">
              <TextInput value={((editJob.niceToHaveSkills as string[]) ?? []).join(', ')} onChange={(e) => setEditJob({ ...editJob, niceToHaveSkills: e.target.value.split(',').map((x) => x.trim()) })} />
            </Field>
          </div>
          <Field label="Pipeline stages (blank = HR default)">
            <TextInput value={((editJob.stages as string[]) ?? []).join(', ')} onChange={(e) => setEditJob({ ...editJob, stages: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
          </Field>
          <Field label="Description">
            <TextArea rows={4} value={String(editJob.description ?? '')} onChange={(e) => setEditJob({ ...editJob, description: e.target.value })} />
          </Field>
        </Modal>
      )}
      {cand && (
        <Modal
          title={cand._id ? String(cand.name) : 'Add candidate'}
          onClose={() => setCand(null)}
          footer={
            manage ? (
              <>
                <GhostButton onClick={() => setCand(null)}>Cancel</GhostButton>
                <PrimaryButton onClick={async () => (await save('/hrms/candidates', cand, cand._id)) && (setCand(null), candidates.reload())}>Save</PrimaryButton>
              </>
            ) : undefined
          }
        >
          {(['name', 'email', 'phone', 'source', 'resumeUrl'] as const).map((k) => (
            <Field key={k} label={k === 'resumeUrl' ? 'Resume link' : k[0].toUpperCase() + k.slice(1)}>
              {k === 'phone' ? (
                <PhoneField token={token} value={String(cand.phone ?? '')} onChange={(phone) => setCand({ ...cand, phone })} inputClass={inputClass} />
              ) : (
                <TextInput value={String(cand[k] ?? '')} onChange={(e) => setCand({ ...cand, [k]: e.target.value })} />
              )}
            </Field>
          ))}
          <Field label="Notes">
            <TextArea rows={3} value={String(cand.notes ?? '')} onChange={(e) => setCand({ ...cand, notes: e.target.value })} />
          </Field>
          {Boolean(cand._id) && <CandidateCopilot key={String(cand._id)} candidate={cand} manage={manage} onCvText={(cvText) => setCand((c) => (c ? { ...c, cvText } : c))} />}
          {((cand.interviews as Row[]) ?? []).map((i, idx) => {
            const panel = ((i.interviewerIds as Row[]) ?? []).some((p) => String((p && typeof p === 'object' ? p._id : p) ?? '') === user?.id);
            return (
              <div key={idx} className="rounded-lg border border-[color:var(--border-subtle)] p-2 text-xs">
                {fmtDate(i.at, true)} · {String(i.mode ?? '')} · rating {String(i.rating ?? '—')} · {String(i.recommendation ?? '')}
                {(manage || panel) && (
                  <button type="button" className="ml-2 text-[color:var(--accent)]" onClick={() => setFeedbackFor({ candidateId: String(cand._id), interview: i })}>
                    {i.recommendation ? 'Edit feedback' : 'Add feedback'}
                  </button>
                )}
                {((i.strengths as string[]) ?? []).length > 0 && <div>Strengths: {((i.strengths as string[]) ?? []).join('; ')}</div>}
                {((i.concerns as string[]) ?? []).length > 0 && <div>Concerns: {((i.concerns as string[]) ?? []).join('; ')}</div>}
                <div className="text-[color:var(--text-muted)]">{String(i.feedback ?? '')}</div>
              </div>
            );
          })}
        </Modal>
      )}
      {feedbackFor && (
        <InterviewFeedbackModal
          candidateId={feedbackFor.candidateId}
          interview={feedbackFor.interview}
          onClose={() => setFeedbackFor(null)}
          onSaved={() => { setFeedbackFor(null); setCand(null); candidates.reload(); }}
        />
      )}
      {kitsOpen && job && <InterviewKitsModal job={job} onClose={() => setKitsOpen(false)} onSaved={() => { setKitsOpen(false); jobs.reload(); }} />}
      {hiring && job && <HireModal candidate={hiring} job={job} onClose={() => setHiring(null)} onHired={() => { candidates.reload(); jobs.reload(); }} />}
      {offering && job && <OfferModal candidate={offering} job={job} onClose={() => setOffering(null)} onChanged={candidates.reload} />}
      {interview && (
        <Modal
          title="Log interview"
          onClose={() => setInterview(null)}
          footer={
            <>
              <GhostButton onClick={() => setInterview(null)}>Cancel</GhostButton>
              <PrimaryButton
                onClick={async () => {
                  if (!token) return;
                  const { candidateId, ...body } = interview;
                  const r = await api.post(`/hrms/candidates/${candidateId}/interviews`, { ...body, rating: body.rating ? Number(body.rating) : undefined, recommendation: body.recommendation || undefined }, token);
                  if (!r.success) return alert(r.message);
                  setInterview(null);
                  candidates.reload();
                }}
              >
                Save
              </PrimaryButton>
            </>
          }
        >
          <Field label="When">
            <TextInput type="datetime-local" value={String(interview.at)} onChange={(e) => setInterview({ ...interview, at: e.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Rating (1-5)">
              <TextInput type="number" min={1} max={5} value={String(interview.rating)} onChange={(e) => setInterview({ ...interview, rating: e.target.value })} />
            </Field>
            <Field label="Recommendation">
              <Select value={String(interview.recommendation)} onChange={(e) => setInterview({ ...interview, recommendation: e.target.value })}>
                <option value="">—</option>
                <option value="strong_yes">Strong yes</option>
                <option value="yes">Yes</option>
                <option value="no">No</option>
                <option value="strong_no">Strong no</option>
              </Select>
            </Field>
          </div>
          <Field label="Feedback">
            <TextArea rows={4} value={String(interview.feedback)} onChange={(e) => setInterview({ ...interview, feedback: e.target.value })} />
          </Field>
        </Modal>
      )}
    </SectionPage>
  );
}

// ── Appraisals ───────────────────────────────────────────────────────────────
export function HrAppraisalsPage() {
  const { token, user } = useAuth();
  const manage = canAny(user, H.apprManage);
  const cycles = useList(canAny(user, H.apprRead, H.apprManage) ? '/hrms/review-cycles' : null);
  const reviews = useList('/hrms/reviews');
  const [cycle, setCycle] = useState<Row | null>(null);
  const [review, setReview] = useState<Row | null>(null);

  const saveCycle = async () => {
    if (!token || !cycle) return;
    const r = cycle._id ? await api.patch(`/hrms/review-cycles/${cycle._id}`, cycle, token) : await api.post('/hrms/review-cycles', cycle, token);
    if (!r.success) return alert(r.message);
    setCycle(null);
    cycles.reload();
  };
  const launch = async (c: Row) => {
    if (!token || !confirm(`Launch "${c.name}" for all active employees?`)) return;
    const r = await api.post(`/hrms/review-cycles/${c._id}/launch`, {}, token);
    alert(r.success ? 'Launched — employees and reviewers were notified.' : r.message);
    cycles.reload();
    reviews.reload();
  };
  const submitReview = async (submit: boolean) => {
    if (!token || !review) return;
    const r = await api.patch(`/hrms/reviews/${review._id}`, { goals: review.goals, selfAnswers: review.selfAnswers, managerAnswers: review.managerAnswers, finalRating: review.finalRating, submit }, token);
    if (!r.success) return alert(r.message);
    setReview(null);
    reviews.reload();
  };
  const questions = ((review?.cycleId as Row)?.questions as string[]) ?? [];
  const isSelf = review && String((review.employeeUserId as Row)?._id ?? review.employeeUserId) === user?.id;
  const answersKey = isSelf && review?.status === 'pending_self' ? 'selfAnswers' : 'managerAnswers';
  return (
    <SectionPage title="Appraisals" subtitle="Review cycles with goals, self review and manager review." toolbar={manage && <PrimaryButton onClick={() => setCycle({ name: '', periodStart: '', periodEnd: '', ratingScale: 5, questions: [], selfReview: true })}>New cycle</PrimaryButton>}>
      {cycles.rows.length > 0 && (
        <div className="grid gap-3 md:grid-cols-3">
          {cycles.rows.map((c) => (
            <div key={String(c._id)} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-sm">{String(c.name)}</span>
                <StatusPill label={String(c.status)} tone={c.status === 'active' ? 'green' : c.status === 'draft' ? 'amber' : 'slate'} />
              </div>
              <div className="text-[11px] text-[color:var(--text-muted)]">
                {fmtDate(c.periodStart)} – {fmtDate(c.periodEnd)}
              </div>
              {manage && (
                <div className="flex gap-3 pt-1 text-xs">
                  <button className="text-[color:var(--accent)]" onClick={() => setCycle(c)}>
                    Edit
                  </button>
                  {c.status === 'draft' && (
                    <button className="text-emerald-600" onClick={() => launch(c)}>
                      Launch
                    </button>
                  )}
                  {c.status === 'active' && (
                    <button className="text-[color:var(--text-muted)]" onClick={async () => token && (await api.patch(`/hrms/review-cycles/${c._id}`, { status: 'closed' }, token), cycles.reload())}>
                      Close
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-[color:var(--text-muted)] border-b border-[color:var(--border-subtle)]">
              <th className="px-4 py-2.5">Employee</th>
              <th className="px-4 py-2.5">Cycle</th>
              <th className="px-4 py-2.5">Reviewer</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5">Rating</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {reviews.rows.map((r) => (
              <tr key={String(r._id)} className="border-b border-[color:var(--border-subtle)] last:border-0">
                <td className="px-4 py-2.5">{String((r.employeeId as Row)?.name ?? '—')}</td>
                <td className="px-4 py-2.5">{String((r.cycleId as Row)?.name ?? '—')}</td>
                <td className="px-4 py-2.5">{String((r.reviewerId as Row)?.name ?? '—')}</td>
                <td className="px-4 py-2.5">
                  <StatusPill label={String(r.status)} tone={r.status === 'completed' ? 'green' : 'amber'} />
                </td>
                <td className="px-4 py-2.5">{String(r.finalRating ?? '—')}</td>
                <td className="px-4 py-2.5 text-right">
                  <button className="text-xs text-[color:var(--accent)] hover:underline" onClick={() => setReview(r)}>
                    Open
                  </button>
                </td>
              </tr>
            ))}
            {reviews.rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-[color:var(--text-muted)]">
                  No reviews assigned to you.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {cycle && (
        <Modal
          wide
          title={cycle._id ? 'Edit cycle' : 'New review cycle'}
          onClose={() => setCycle(null)}
          footer={
            <>
              <GhostButton onClick={() => setCycle(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={saveCycle}>Save</PrimaryButton>
            </>
          }
        >
          <Field label="Name">
            <TextInput value={String(cycle.name ?? '')} onChange={(e) => setCycle({ ...cycle, name: e.target.value })} />
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Period start">
              <TextInput type="date" value={String(cycle.periodStart ?? '').slice(0, 10)} onChange={(e) => setCycle({ ...cycle, periodStart: e.target.value })} />
            </Field>
            <Field label="Period end">
              <TextInput type="date" value={String(cycle.periodEnd ?? '').slice(0, 10)} onChange={(e) => setCycle({ ...cycle, periodEnd: e.target.value })} />
            </Field>
            <Field label="Rating scale">
              <TextInput type="number" min={3} max={10} value={String(cycle.ratingScale ?? 5)} onChange={(e) => setCycle({ ...cycle, ratingScale: Number(e.target.value) })} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={Boolean(cycle.selfReview)} onChange={(e) => setCycle({ ...cycle, selfReview: e.target.checked })} /> Employees write a self review first
          </label>
          <Field label="Questions (one per line)">
            <TextArea rows={5} value={((cycle.questions as string[]) ?? []).join('\n')} onChange={(e) => setCycle({ ...cycle, questions: e.target.value.split('\n') })} />
          </Field>
        </Modal>
      )}
      {review && (
        <Modal
          wide
          title={`Review · ${String((review.employeeId as Row)?.name ?? '')}`}
          onClose={() => setReview(null)}
          footer={
            review.status !== 'completed' ? (
              <>
                <GhostButton onClick={() => submitReview(false)}>Save draft</GhostButton>
                <PrimaryButton onClick={() => submitReview(true)}>Submit</PrimaryButton>
              </>
            ) : undefined
          }
        >
          {isSelf ? (
            <EvidenceShownPanel reviewId={String(review._id)} />
          ) : (
            <ReviewHelperPanel
              reviewId={String(review._id)}
              editable={review.status === 'pending_manager'}
              answers={(review.managerAnswers as string[]) ?? []}
              onUse={(text) => {
                if (!questions.length) return alert('This cycle has no questions to add the draft to. Copy what you need into the goal comments.');
                const arr = [...((review.managerAnswers as string[]) ?? [])];
                arr[0] = [arr[0], text].filter((x) => x?.trim()).join('\n\n');
                setReview({ ...review, managerAnswers: arr });
              }}
            />
          )}
          <Field label="Goals">
            <div className="space-y-2">
              {((review.goals as Row[]) ?? []).map((g, i) => {
                const goals = (review.goals as Row[]) ?? [];
                const upd = (p: Row) => setReview({ ...review, goals: goals.map((x, j) => (j === i ? { ...x, ...p } : x)) });
                return (
                  <div key={i} className="grid grid-cols-[1fr_4rem_4rem_4rem] gap-2 items-center">
                    <TextInput value={String(g.title ?? '')} onChange={(e) => upd({ title: e.target.value })} />
                    <TextInput type="number" title="Weight" value={String(g.weight ?? 1)} onChange={(e) => upd({ weight: Number(e.target.value) })} />
                    <TextInput type="number" title="Self score" value={String(g.selfScore ?? '')} onChange={(e) => upd({ selfScore: Number(e.target.value) })} />
                    <TextInput type="number" title="Manager score" value={String(g.managerScore ?? '')} onChange={(e) => upd({ managerScore: Number(e.target.value) })} />
                  </div>
                );
              })}
              <GhostButton onClick={() => setReview({ ...review, goals: [...((review.goals as Row[]) ?? []), { title: '', weight: 1 }] })}>+ Goal</GhostButton>
              <p className="text-[11px] text-[color:var(--text-muted)]">Columns: goal · weight · self score · manager score</p>
            </div>
          </Field>
          {questions.map((q, i) => (
            <Field key={i} label={q}>
              {review.status === 'completed' ? (
                <div className="text-sm space-y-1">
                  <p>
                    <b>Self:</b> {String(((review.selfAnswers as string[]) ?? [])[i] ?? '—')}
                  </p>
                  <p>
                    <b>Manager:</b> {String(((review.managerAnswers as string[]) ?? [])[i] ?? '—')}
                  </p>
                </div>
              ) : (
                <TextArea
                  rows={3}
                  value={String(((review[answersKey] as string[]) ?? [])[i] ?? '')}
                  onChange={(e) => {
                    const arr = [...((review[answersKey] as string[]) ?? [])];
                    arr[i] = e.target.value;
                    setReview({ ...review, [answersKey]: arr });
                  }}
                />
              )}
            </Field>
          ))}
          {!isSelf && review.status === 'pending_manager' && (
            <Field label="Final rating">
              <TextInput type="number" value={String(review.finalRating ?? '')} onChange={(e) => setReview({ ...review, finalRating: Number(e.target.value) })} />
            </Field>
          )}
        </Modal>
      )}
    </SectionPage>
  );
}
