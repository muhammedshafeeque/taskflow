import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, organizationsApi, type MonitorWhatsappEditors, type MonitorWhatsappSettings } from '../../lib/api';
import { PersonSelect, toPeople } from '../people';

type Member = { _id: string; name: string; email: string };
type Row = { label: string; number: string; triggers: string[]; enabled: boolean };

const inputClass =
  'rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-sm text-[color:var(--text-primary)]';

const EDITOR_OPTIONS: Array<{ id: MonitorWhatsappEditors; label: string }> = [
  { id: 'alert_managers', label: 'Anyone who manages alerts' },
  { id: 'project_managers', label: 'Only Monitor project managers' },
  { id: 'listed_users', label: 'Only the people listed below' },
];

/**
 * WhatsApp alerts for a Monitor project (AUT-421): which chats get which triggers, who may change it, and the hourly
 * caps. The same settings can be read and changed through the MCP tools.
 */
export default function WhatsappAlertsCard({ projectId }: { projectId: string }) {
  const { token, user } = useAuth();
  const isProjectManager = canAny(user, 'taskflow.monitor.project.manage');
  const [data, setData] = useState<MonitorWhatsappSettings | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [defaults, setDefaults] = useState<string[]>([]);
  const [editors, setEditors] = useState<MonitorWhatsappEditors>('alert_managers');
  const [editorIds, setEditorIds] = useState<string[]>([]);
  const [perChat, setPerChat] = useState(10);
  const [perProject, setPerProject] = useState(30);
  const [reportHeld, setReportHeld] = useState(true);
  const [members, setMembers] = useState<Member[]>([]);
  const [msg, setMsg] = useState('');

  function apply(d: MonitorWhatsappSettings) {
    setData(d);
    setEnabled(d.enabled);
    setRows(d.recipients.map((r) => ({ label: r.label, number: r.number, triggers: r.triggers, enabled: r.enabled })));
    setDefaults(d.defaultTriggers);
    setEditors(d.editors);
    setEditorIds(d.editorUserIds);
    setPerChat(d.maxPerHourPerRecipient);
    setPerProject(d.maxPerHourProject);
    setReportHeld(d.reportHeldBack);
  }

  useEffect(() => {
    if (!token) return;
    monitorApi.getWhatsappAlerts(projectId, token).then((r) => {
      if (r.success && r.data) apply(r.data);
    });
    const orgId = (user as { activeOrganizationId?: string } | null)?.activeOrganizationId;
    if (orgId && isProjectManager) {
      organizationsApi.listMembers(orgId, token).then((r) => {
        setMembers(
          (r.success && r.data ? r.data.members : [])
            .filter((m) => m.status === 'active' && m.user)
            .map((m) => ({ _id: m.user!._id, name: m.user!.name, email: m.user!.email }))
        );
      });
    }
  }, [token, projectId, user, isProjectManager]);

  if (!data) return null;
  const canEdit = Boolean(data.canEdit);
  const labelOf = (id: string) => data.availableTriggers.find((t) => t.id === id)?.label ?? id;
  const nameOf = (id: string) => members.find((m) => m._id === id)?.name ?? data.editorsResolved.find((p) => p._id === id)?.name ?? id;
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function save() {
    if (!token) return;
    setMsg('');
    const r = await monitorApi.setWhatsappAlerts(
      projectId,
      {
        enabled,
        recipients: rows.filter((x) => x.number.trim()).map((x) => ({ label: x.label, number: x.number, triggers: x.triggers, enabled: x.enabled })),
        defaultTriggers: defaults,
        maxPerHourPerRecipient: perChat,
        maxPerHourProject: perProject,
        reportHeldBack: reportHeld,
        ...(isProjectManager ? { editors, editorUserIds: editorIds } : {}),
      },
      token
    );
    if (r.success && r.data) {
      apply(r.data);
      setMsg('Saved');
    } else setMsg(r.message ?? 'Save failed');
  }

  async function test() {
    if (!token) return;
    setMsg('');
    const r = await monitorApi.testWhatsappAlerts(projectId, token);
    if (r.success && r.data) setMsg(`Test sent to ${r.data.sent} chat${r.data.sent === 1 ? '' : 's'}${r.data.failed ? `, ${r.data.failed} failed` : ''}`);
    else setMsg(r.message ?? 'Test failed');
  }

  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[color:var(--text-primary)]">WhatsApp alerts</h3>
          <p className="text-xs text-[color:var(--text-muted)]">
            Rules with WhatsApp switched on, and tickets raised from errors, are sent by the WhatsApp bot to these chats.
            {!data.botConnected && ' The WhatsApp bot is not connected to this server, so nothing will be sent yet.'}
          </p>
        </div>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={enabled} disabled={!canEdit} onChange={(e) => setEnabled(e.target.checked)} /> Send to WhatsApp
        </label>
      </div>

      <div className="space-y-2">
        {rows.map((row, i) => (
          <div key={i} className="space-y-1 rounded-lg border border-[color:var(--border-subtle)] px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                className={`${inputClass} w-40`}
                placeholder="Name, e.g. Ops group"
                aria-label={`Recipient ${i + 1} name`}
                value={row.label}
                disabled={!canEdit}
                onChange={(e) => setRow(i, { label: e.target.value })}
              />
              <input
                className={`${inputClass} w-56`}
                placeholder="+91 98765 43210 or chat id"
                aria-label={`Recipient ${i + 1} number`}
                value={row.number}
                disabled={!canEdit}
                onChange={(e) => setRow(i, { number: e.target.value })}
              />
              <label className="flex items-center gap-1 text-xs">
                <input type="checkbox" checked={row.enabled} disabled={!canEdit} onChange={(e) => setRow(i, { enabled: e.target.checked })} /> On
              </label>
              {canEdit && (
                <button type="button" className="text-xs text-rose-500" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                  Remove
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-[color:var(--text-muted)]">
              <span>{row.triggers.length ? 'Gets:' : 'Gets the default triggers. Or choose:'}</span>
              {data.availableTriggers.map((t) => (
                <label key={t.id} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={row.triggers.includes(t.id)}
                    disabled={!canEdit}
                    onChange={() => setRow(i, { triggers: toggle(row.triggers, t.id) })}
                  />
                  {t.label}
                </label>
              ))}
            </div>
          </div>
        ))}
        {canEdit && rows.length < 20 && (
          <button
            type="button"
            className="text-xs text-cyan-400"
            onClick={() => setRows((rs) => [...rs, { label: '', number: '', triggers: [], enabled: true }])}
          >
            + Add number or group
          </button>
        )}
        {rows.length === 0 && !canEdit && <p className="text-xs text-[color:var(--text-muted)]">No WhatsApp numbers yet.</p>}
      </div>

      <div className="space-y-1">
        <p className="text-xs font-medium text-[color:var(--text-primary)]">Default triggers</p>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {data.availableTriggers.map((t) => (
            <label key={t.id} className="flex items-center gap-1">
              <input type="checkbox" checked={defaults.includes(t.id)} disabled={!canEdit} onChange={() => setDefaults((d) => toggle(d, t.id))} />
              {t.label}
            </label>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-xs text-[color:var(--text-muted)]">
        <label className="flex items-center gap-1">
          At most
          <input type="number" min={1} max={200} value={perChat} disabled={!canEdit} onChange={(e) => setPerChat(Number(e.target.value))} className={`${inputClass} w-16`} />
          messages per chat per hour
        </label>
        <label className="flex items-center gap-1">
          and
          <input type="number" min={1} max={1000} value={perProject} disabled={!canEdit} onChange={(e) => setPerProject(Number(e.target.value))} className={`${inputClass} w-16`} />
          for the project
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={reportHeld} disabled={!canEdit} onChange={(e) => setReportHeld(e.target.checked)} />
          Say how many were held back
        </label>
      </div>

      <div className="space-y-1 text-xs">
        <p className="font-medium text-[color:var(--text-primary)]">Who can change these settings</p>
        {isProjectManager ? (
          <>
            <select className={inputClass} value={editors} onChange={(e) => setEditors(e.target.value as MonitorWhatsappEditors)} aria-label="Who can change WhatsApp alert settings">
              {EDITOR_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            {editors === 'listed_users' && (
              <div className="space-y-1">
                {editorIds.map((id) => (
                  <div key={id} className="flex items-center gap-2">
                    <span>{nameOf(id)}</span>
                    <button type="button" className="text-rose-500" onClick={() => setEditorIds((ids) => ids.filter((x) => x !== id))}>
                      Remove
                    </button>
                  </div>
                ))}
                <PersonSelect
                  size="sm"
                  className="w-56"
                  value=""
                  onChange={(v) => v && setEditorIds((ids) => [...ids, v])}
                  people={toPeople(members.filter((m) => !editorIds.includes(m._id)))}
                  placeholder="+ Add person…"
                  aria-label="Add person who can change WhatsApp alert settings"
                />
              </div>
            )}
          </>
        ) : (
          <p className="text-[color:var(--text-muted)]">
            {EDITOR_OPTIONS.find((o) => o.id === data.editors)?.label}
            {data.editors === 'listed_users' && data.editorsResolved.length ? `: ${data.editorsResolved.map((p) => p.name).join(', ')}` : ''}
          </p>
        )}
        <p className="text-[11px] text-[color:var(--text-muted)]">Monitor project managers can always change them.</p>
      </div>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-primary px-3 py-1 rounded-md text-xs" onClick={save}>
            Save WhatsApp settings
          </button>
          <button type="button" className="rounded-md border border-[color:var(--border-subtle)] px-3 py-1 text-xs" onClick={test}>
            Send test message
          </button>
          {msg && <span className="text-xs text-[color:var(--text-muted)]">{msg}</span>}
        </div>
      )}
      {!canEdit && <p className="text-[11px] text-[color:var(--text-muted)]">You can view these settings but not change them. Defaults: {data.defaultTriggers.map(labelOf).join(', ')}.</p>}
    </div>
  );
}
