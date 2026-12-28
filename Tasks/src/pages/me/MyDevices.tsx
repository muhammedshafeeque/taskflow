import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { lifecycleApi, uploadFile, type AssetHandover, type DeviceCondition, type MyDevices } from '../../lib/api';
import { Field, GhostButton, Modal, PrimaryButton, Select, StatusPill, TextArea } from '../../components/moduleKit';
import { formatDateDDMMYYYY } from '../../lib/dateFormat';
import { assetCategories } from '../../lib/modulePickLists';

/** Me → devices (AUT-211): ask for a device, sign for one handed to you, and follow your requests. */

const CONDITIONS: DeviceCondition[] = ['new', 'good', 'fair', 'damaged', 'not_working'];
const TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'slate'> = {
  pending_approval: 'amber', approved: 'blue', ordering: 'blue', fulfilled: 'green', rejected: 'red', cancelled: 'slate',
};
const assetName = (a: AssetHandover['assetId']) => (typeof a === 'object' && a ? `${a.name} (${a.assetTag})` : 'Device');

function RequestModal({ onClose, onSent }: { onClose: () => void; onSent: () => void }) {
  const { token } = useAuth();
  const [d, setD] = useState({ category: 'laptop', reason: '', urgency: 'normal' });
  const [error, setError] = useState('');
  const send = async () => {
    if (!token) return;
    const r = await lifecycleApi.requestDevice(d, token);
    if (r.success) onSent();
    else setError(r.message ?? 'Could not send the request');
  };
  return (
    <Modal title="Request a device" onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={() => void send()} disabled={!d.reason.trim()}>Send request</PrimaryButton></>}>
      <Field label="Type">
        <Select value={d.category} onChange={(e) => setD({ ...d, category: e.target.value })}>
          {assetCategories(d.category).map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </Select>
      </Field>
      <Field label="Why you need it">
        <TextArea rows={3} value={d.reason} onChange={(e) => setD({ ...d, reason: e.target.value })} placeholder="For example: joining the mobile team, my laptop is too slow for builds" />
      </Field>
      <Field label="Urgency">
        <Select value={d.urgency} onChange={(e) => setD({ ...d, urgency: e.target.value })}>
          {['low', 'normal', 'high'].map((u) => <option key={u} value={u}>{u}</option>)}
        </Select>
      </Field>
      <p className="text-xs text-[color:var(--text-muted)]">Your manager approves it first, then IT.</p>
      {error && <p className="text-sm text-red-400">{error}</p>}
    </Modal>
  );
}

function SignModal({ handover, policy, onClose, onSigned }: { handover: AssetHandover; policy: MyDevices['policy']; onClose: () => void; onSigned: () => void }) {
  const { token } = useAuth();
  const [condition, setCondition] = useState<DeviceCondition>(handover.conditionOut);
  const [note, setNote] = useState('');
  const [photos, setPhotos] = useState<string[]>([]);
  const [accept, setAccept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const upload = async (files: FileList | null) => {
    if (!token || !files?.length) return;
    setBusy(true);
    const urls = [...photos];
    for (const f of Array.from(files).slice(0, 10 - urls.length)) {
      const r = await uploadFile(f, token);
      if (r.success && r.data) urls.push(r.data.url);
    }
    setPhotos(urls);
    setBusy(false);
  };
  const sign = async () => {
    if (!token) return;
    const r = await lifecycleApi.acknowledge(handover._id, { condition, note, photoUrls: photos, acceptPolicy: policy ? accept : undefined, policyVersion: policy?.version }, token);
    if (r.success) onSigned();
    else setError(r.message ?? 'Could not sign for the device');
  };
  return (
    <Modal
      title={`Sign for ${assetName(handover.assetId)}`}
      onClose={onClose}
      footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton disabled={busy || (Boolean(policy) && !accept)} onClick={() => void sign()}>I received it</PrimaryButton></>}
    >
      <p className="text-sm">Handed to you on {formatDateDDMMYYYY(handover.handedOverAt)} as <b>{handover.conditionOut.replace('_', ' ')}</b>{handover.noteOut ? `: ${handover.noteOut}` : ''}.</p>
      <Field label="Condition you received it in">
        <Select value={condition} onChange={(e) => setCondition(e.target.value as DeviceCondition)}>
          {CONDITIONS.map((c) => <option key={c} value={c}>{c.replace('_', ' ')}</option>)}
        </Select>
      </Field>
      <Field label="Anything to note (scratches, missing charger)">
        <TextArea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Field label="Photos (optional)">
        <input type="file" accept="image/*" multiple onChange={(e) => void upload(e.target.files)} className="text-xs" />
        {photos.length > 0 && <p className="text-xs text-[color:var(--text-muted)]">{photos.length} photo{photos.length === 1 ? '' : 's'} added</p>}
      </Field>
      {policy && (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} className="mt-1" />
          <span>
            I have read and accept the <Link to={`/me/policies/${policy._id}`} className="text-[color:var(--accent)] hover:underline" target="_blank">{policy.title}</Link> (version {policy.version}).
          </span>
        </label>
      )}
      {error && <p className="text-sm text-red-400">{error}</p>}
    </Modal>
  );
}

export function MyDevicesCard() {
  const { token } = useAuth();
  const [data, setData] = useState<MyDevices | null>(null);
  const [asking, setAsking] = useState(false);
  const [signing, setSigning] = useState<AssetHandover | null>(null);
  const load = useCallback(() => {
    if (token) void lifecycleApi.myDevices(token).then((r) => r.success && r.data && setData(r.data));
  }, [token]);
  useEffect(load, [load]);
  if (!data) return null;
  const waiting = data.handovers.filter((h) => !h.acknowledgedAt);
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Devices</h2>
        <PrimaryButton onClick={() => setAsking(true)}>Request a device</PrimaryButton>
      </div>
      {waiting.map((h) => (
        <div key={h._id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/5 px-4 py-3 text-sm">
          <span>{assetName(h.assetId)} was handed to you. Check it and sign for it.</span>
          <PrimaryButton onClick={() => setSigning(h)}>Sign for it</PrimaryButton>
        </div>
      ))}
      {data.requests.length > 0 && (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-[color:var(--text-muted)]">
            <tr><th className="py-1">Request</th><th>Type</th><th>Asked</th><th>Status</th><th /></tr>
          </thead>
          <tbody>
            {data.requests.map((r) => (
              <tr key={r._id} className="border-t border-[color:var(--border-subtle)]">
                <td className="py-1.5">{r.number}</td>
                <td>{r.category}</td>
                <td>{formatDateDDMMYYYY(r.createdAt)}</td>
                <td><StatusPill label={r.status} tone={TONE[r.status]} />{r.decisionNote ? <span className="ml-2 text-xs text-[color:var(--text-muted)]">{r.decisionNote}</span> : null}</td>
                <td className="text-right">
                  {['pending_approval', 'approved'].includes(r.status) && token && (
                    <GhostButton onClick={() => void lifecycleApi.cancelMyRequest(r._id, token).then(load)}>Withdraw</GhostButton>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {asking && <RequestModal onClose={() => setAsking(false)} onSent={() => { setAsking(false); load(); }} />}
      {signing && <SignModal handover={signing} policy={data.policy} onClose={() => setSigning(null)} onSigned={() => { setSigning(null); load(); }} />}
    </div>
  );
}
