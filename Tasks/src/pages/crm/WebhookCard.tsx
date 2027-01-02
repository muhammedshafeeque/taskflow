import { useState } from 'react';
import { FiEdit2, FiPause, FiPlay, FiRefreshCw, FiSend, FiTrash2 } from 'react-icons/fi';
import { crmApi, type CrmWebhook, type CrmWebhookDelivery } from '../../lib/api';
import { Chip, Field } from './crmKit';
import { btnPrimary, btnSecondary, errorOf, inputCls } from './crmFormat';

const when = (v?: string | null) => (v ? new Date(v).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

const STATUS_TONE: Record<CrmWebhookDelivery['status'], 'good' | 'warn' | 'bad'> = { succeeded: 'good', pending: 'warn', failed: 'bad' };
const STATUS_LABEL: Record<CrmWebhookDelivery['status'], string> = { succeeded: 'Delivered', pending: 'Retrying', failed: 'Failed' };

/**
 * One workspace webhook (AUT-442): edit it, pause or resume it, send a test event, and see what was sent to it,
 * with a resend for each delivery.
 */
export default function WebhookCard({
  hook,
  token,
  events,
  onChanged,
  onDelete,
  onError,
}: {
  hook: CrmWebhook;
  token: string;
  events: string[];
  onChanged: () => void;
  onDelete: () => void;
  onError: (message: string) => void;
}) {
  const [editing, setEditing] = useState<{ name: string; url: string; events: string[] } | null>(null);
  const [deliveries, setDeliveries] = useState<CrmWebhookDelivery[] | null>(null);
  const [filter, setFilter] = useState<CrmWebhookDelivery['status'] | ''>('');
  const [open, setOpen] = useState<CrmWebhookDelivery | null>(null);
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<CrmWebhookDelivery | null>(null);

  async function loadDeliveries(status: CrmWebhookDelivery['status'] | '' = filter) {
    const res = await crmApi.listWebhookDeliveries(hook._id, token, status || undefined);
    if (!res.success || !res.data) return onError(errorOf(res, 'Could not load the deliveries.'));
    setDeliveries(res.data);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    if (!editing.events.length) return onError('Pick at least one event.');
    setBusy(true);
    const res = await crmApi.updateWebhook(hook._id, { name: editing.name.trim(), url: editing.url.trim(), events: editing.events }, token);
    setBusy(false);
    if (!res.success) return onError(errorOf(res, 'Could not save the webhook.'));
    setEditing(null);
    onChanged();
  }

  async function setEnabled(enabled: boolean) {
    setBusy(true);
    const res = await crmApi.updateWebhook(hook._id, { enabled }, token);
    setBusy(false);
    if (!res.success) return onError(errorOf(res, enabled ? 'Could not resume the webhook.' : 'Could not pause the webhook.'));
    onChanged();
  }

  async function sendTest() {
    setBusy(true);
    const res = await crmApi.testWebhook(hook._id, token);
    setBusy(false);
    if (!res.success || !res.data) return onError(errorOf(res, 'Could not send the test event.'));
    setTestResult(res.data);
    if (deliveries) void loadDeliveries();
    onChanged();
  }

  async function resend(d: CrmWebhookDelivery) {
    setBusy(true);
    const res = await crmApi.resendWebhookDelivery(hook._id, d._id, token);
    setBusy(false);
    if (!res.success) return onError(errorOf(res, 'Could not resend the delivery.'));
    void loadDeliveries();
    onChanged();
  }

  async function showBody(d: CrmWebhookDelivery) {
    if (open?._id === d._id) return setOpen(null);
    const res = await crmApi.getWebhookDelivery(hook._id, d._id, token);
    if (!res.success || !res.data) return onError(errorOf(res, 'Could not load the delivery.'));
    setOpen(res.data);
  }

  const state = hook.enabled ? (
    <Chip tone="good">Active</Chip>
  ) : hook.autoPausedAt ? (
    <Chip tone="bad" title={`Paused on ${when(hook.autoPausedAt)} after ${hook.consecutiveFailures ?? 0} failures in a row`}>
      Paused after failures
    </Chip>
  ) : (
    <Chip tone="neutral">Paused</Chip>
  );

  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
      {editing ? (
        <form onSubmit={save} className="space-y-3">
          <Field label="Name">
            <input required value={editing.name} onChange={(e) => setEditing((f) => f && { ...f, name: e.target.value })} className={inputCls} />
          </Field>
          <Field label="Endpoint URL">
            <input required type="url" value={editing.url} onChange={(e) => setEditing((f) => f && { ...f, url: e.target.value })} className={inputCls} />
          </Field>
          <div className="flex flex-wrap gap-1.5">
            {events.map((ev) => {
              const on = editing.events.includes(ev);
              return (
                <button
                  key={ev}
                  type="button"
                  onClick={() => setEditing((f) => f && { ...f, events: on ? f.events.filter((x) => x !== ev) : [...f.events, ev] })}
                  className={`rounded-full px-2.5 py-0.5 text-[11px] border transition font-mono ${
                    on ? 'border-[color:var(--accent)] bg-[color:var(--accent-subtle)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'
                  }`}
                >
                  {ev}
                </button>
              );
            })}
          </div>
          <div className="flex gap-2">
            <button type="submit" className={btnPrimary} disabled={busy}>
              Save
            </button>
            <button type="button" className={btnSecondary} onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="flex justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <p className="font-medium text-sm">{hook.name}</p>
              {state}
            </div>
            <p className="text-xs text-[color:var(--text-muted)] break-all">{hook.url}</p>
            {hook.lastDeliveryAt && (
              <p className="text-xs text-[color:var(--text-muted)] mt-1">
                Last delivery {when(hook.lastDeliveryAt)}: {hook.lastDeliveryOk ? 'delivered' : 'failed'}
                {!hook.lastDeliveryOk && hook.consecutiveFailures ? ` (${hook.consecutiveFailures} failures in a row)` : ''}
              </p>
            )}
            <div className="flex flex-wrap gap-1 mt-2">
              {(hook.events ?? []).map((ev) => (
                <Chip key={ev} tone="info">
                  {ev}
                </Chip>
              ))}
            </div>
          </div>
          <div className="flex items-start gap-1 shrink-0">
            <button type="button" className="p-1.5 rounded-md hover:bg-[color:var(--bg-muted)]" aria-label={`Edit ${hook.name}`} title="Edit" onClick={() => setEditing({ name: hook.name, url: hook.url, events: [...(hook.events ?? [])] })}>
              <FiEdit2 />
            </button>
            <button
              type="button"
              className="p-1.5 rounded-md hover:bg-[color:var(--bg-muted)]"
              aria-label={hook.enabled ? `Pause ${hook.name}` : `Resume ${hook.name}`}
              title={hook.enabled ? 'Pause' : 'Resume'}
              disabled={busy}
              onClick={() => void setEnabled(!hook.enabled)}
            >
              {hook.enabled ? <FiPause /> : <FiPlay />}
            </button>
            <button type="button" className="p-1.5 rounded-md text-red-400 hover:bg-red-500/10" aria-label={`Delete ${hook.name}`} title="Delete" onClick={onDelete}>
              <FiTrash2 />
            </button>
          </div>
        </div>
      )}
      {!hook.enabled && hook.autoPausedAt && !editing && (
        <p className="text-xs text-red-400">It was paused because it kept failing. Events since then are kept and go out when you resume it.</p>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" className={btnSecondary} disabled={busy} onClick={() => void sendTest()}>
          <FiSend /> Send test event
        </button>
        <button type="button" className={btnSecondary} onClick={() => (deliveries ? setDeliveries(null) : void loadDeliveries())}>
          {deliveries ? 'Hide deliveries' : 'Show deliveries'}
        </button>
      </div>
      {testResult && (
        <p className={`text-xs ${testResult.status === 'succeeded' ? 'text-emerald-400' : 'text-red-400'}`}>
          Test event {testResult.status === 'succeeded' ? `delivered (HTTP ${testResult.lastStatusCode})` : `failed: ${testResult.lastError ?? 'no answer'}`}
        </p>
      )}

      {deliveries && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor={`wh-filter-${hook._id}`} className="text-[color:var(--text-muted)]">
              Show
            </label>
            <select
              id={`wh-filter-${hook._id}`}
              value={filter}
              onChange={(e) => {
                const v = e.target.value as CrmWebhookDelivery['status'] | '';
                setFilter(v);
                void loadDeliveries(v);
              }}
              className={`${inputCls} !w-auto !py-1 text-xs`}
            >
              <option value="">All</option>
              <option value="failed">Failed</option>
              <option value="pending">Retrying</option>
              <option value="succeeded">Delivered</option>
            </select>
            <button type="button" className="p-1 rounded hover:bg-[color:var(--bg-muted)]" aria-label="Refresh deliveries" onClick={() => void loadDeliveries()}>
              <FiRefreshCw />
            </button>
          </div>
          {deliveries.length === 0 && <p className="text-xs text-[color:var(--text-muted)]">Nothing sent yet.</p>}
          <ul className="divide-y divide-[color:var(--border-subtle)] rounded-lg border border-[color:var(--border-subtle)]">
            {deliveries.map((d) => (
              <li key={d._id} className="p-2 text-xs space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Chip tone={STATUS_TONE[d.status]}>{STATUS_LABEL[d.status]}</Chip>
                  <span className="font-mono">{d.event}</span>
                  {d.test && <Chip tone="neutral">Test</Chip>}
                  {d.resentFrom && <Chip tone="neutral">Resent</Chip>}
                  <span className="text-[color:var(--text-muted)]">{when(d.createdAt)}</span>
                  <span className="text-[color:var(--text-muted)]">
                    {d.attempts} {d.attempts === 1 ? 'attempt' : 'attempts'}
                    {d.lastStatusCode ? `, HTTP ${d.lastStatusCode}` : ''}
                  </span>
                  <span className="ml-auto flex gap-2">
                    <button type="button" className="underline" onClick={() => void showBody(d)}>
                      {open?._id === d._id ? 'Hide' : 'Details'}
                    </button>
                    <button type="button" className="underline" disabled={busy} onClick={() => void resend(d)}>
                      Resend
                    </button>
                  </span>
                </div>
                {d.status === 'pending' && d.nextAttemptAt && <p className="text-[color:var(--text-muted)]">Next try {when(d.nextAttemptAt)}</p>}
                {d.lastError && <p className="text-red-400 break-all">{d.lastError}</p>}
                {open?._id === d._id && open.body && (
                  <pre className="max-h-48 overflow-auto rounded bg-[color:var(--bg-muted)] p-2 font-mono text-[11px] whitespace-pre-wrap break-all">{open.body}</pre>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
