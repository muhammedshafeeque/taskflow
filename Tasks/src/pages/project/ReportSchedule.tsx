import { useState } from 'react';
import { PersonMultiSelect, toPeople } from '../../components/people';
import { Field, GhostButton, Modal, PrimaryButton, Select, TextInput } from '../../components/moduleKit';
import { useAuth } from '../../contexts/useAuth';
import { api, projectsApi, type ProjectMember, type StatusReportSchedule } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Project → Risks & reports → Status reports → Schedule (AUT-103). */
export default function ReportSchedule({ projectId, value, onClose, onSaved }: { projectId: string; value: StatusReportSchedule; onClose: () => void; onSaved: (s: StatusReportSchedule) => void }) {
  const { token } = useAuth();
  const [form, setForm] = useState(value);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useLoad(token ? `${token}|${projectId}` : null, async (active) => {
    const r = await projectsApi.getMembers(projectId, token!);
    if (active() && r.success) setMembers(r.data ?? []);
  });
  const save = async () => {
    if (!token) return;
    setBusy(true);
    const { frequency, weekday, monthDay, shareWithCustomer, emailCustomer, reminderUserIds } = form;
    const r = await api.put<StatusReportSchedule>(`/projects/${projectId}/governance/status-reports/schedule`, { frequency, weekday, monthDay, shareWithCustomer, emailCustomer, reminderUserIds }, token);
    setBusy(false);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not save the schedule');
    onSaved(r.data);
  };
  return (
    <Modal
      title="Status report schedule"
      onClose={onClose}
      footer={
        <>
          <GhostButton onClick={onClose}>Cancel</GhostButton>
          <PrimaryButton onClick={save} disabled={busy}>
            Save
          </PrimaryButton>
        </>
      }
    >
      <p className="text-xs text-[color:var(--text-muted)]">
        A draft is prepared on the chosen day with the numbers, finished issues and open risks filled in. It is never published on its own.
      </p>
      <Field label="Draft a report">
        <Select aria-label="Draft a report" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value as StatusReportSchedule['frequency'] })}>
          <option value="off">Never, only by hand</option>
          <option value="weekly">Every week</option>
          <option value="monthly">Every month</option>
        </Select>
      </Field>
      {form.frequency === 'weekly' && (
        <Field label="On">
          <Select aria-label="Weekday" value={String(form.weekday)} onChange={(e) => setForm({ ...form, weekday: Number(e.target.value) })}>
            {WEEKDAYS.map((d, i) => (
              <option key={d} value={i}>
                {d}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {form.frequency === 'monthly' && (
        <Field label="Day of the month">
          <TextInput type="number" min={1} max={31} aria-label="Day of the month" value={form.monthDay || ''} onChange={(e) => setForm({ ...form, monthDay: Number(e.target.value) })} />
        </Field>
      )}
      {form.frequency !== 'off' && (
        <>
          <p className="text-xs text-[color:var(--text-muted)]">
            Each report covers the {form.frequency === 'weekly' ? 'seven days' : 'month'} up to the day before.
            {form.frequency === 'monthly' && form.monthDay > 28 && ' Shorter months use their last day.'}
          </p>
          <Field label="Tell these people when a draft is ready (blank = the project lead)">
            <PersonMultiSelect values={form.reminderUserIds} onChange={(ids) => setForm({ ...form, reminderUserIds: ids })} people={toPeople(members.map((m) => m.user).filter(Boolean))} aria-label="People to tell" />
          </Field>
        </>
      )}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.shareWithCustomer} onChange={(e) => setForm({ ...form, shareWithCustomer: e.target.checked })} /> Share reports with the customer by default
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={form.emailCustomer} onChange={(e) => setForm({ ...form, emailCustomer: e.target.checked })} /> Email the customer's portal users when one is published
      </label>
      {error && (
        <p role="alert" className="text-sm text-rose-500">
          {error}
        </p>
      )}
    </Modal>
  );
}
