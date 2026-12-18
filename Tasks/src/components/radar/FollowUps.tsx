import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { radarApi, type MyRiskFollowUp } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { Field, GhostButton, Modal, PrimaryButton, TextArea } from '../moduleKit';
import { LevelMark } from './RadarChart';
import { dayText, levelOf } from './radarFormat';

/** Risks I was asked to look into, and those I asked others about. */
export function FollowUps() {
  const { token, user } = useAuth();
  const [rows, setRows] = useState<MyRiskFollowUp[]>([]);
  const [error, setError] = useState('');
  const [closing, setClosing] = useState<MyRiskFollowUp | null>(null);
  const { loading, reload } = useLoad(token ? 'follow-ups' : null, async (active) => {
    const r = await radarApi.followUps(token!);
    if (!active()) return;
    setRows(r.data ?? []);
    setError(r.success ? '' : (r.message ?? 'Could not load the follow-ups'));
  });
  if (loading && !rows.length) return <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>;
  const myId = user?.id;
  const groups = [
    { title: 'For you', list: rows.filter((f) => f.status === 'open' && f.assignee.id === myId) },
    { title: 'You asked others', list: rows.filter((f) => f.status === 'open' && f.assignee.id !== myId) },
    { title: 'Done', list: rows.filter((f) => f.status === 'done') },
  ].filter((g) => g.list.length);
  return (
    <div className="max-w-4xl space-y-6">
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {!groups.length && !error && <p className="text-sm text-[color:var(--text-muted)]">No follow-ups yet. Open a risk on the radar and choose “Assign follow-up”.</p>}
      {groups.map((g) => (
        <section key={g.title}>
          <h2 className="mb-2 text-sm font-semibold">{g.title}</h2>
          <ul className="divide-y divide-[color:var(--border-subtle)] rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]">
            {g.list.map((f) => (
              <li key={f.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{f.title === null ? 'A record you can no longer open' : f.link ? <Link to={f.link} className="hover:underline">{f.title}</Link> : f.title}</div>
                  {f.risk ? (
                    <div className="flex items-baseline gap-1.5"><LevelMark level={f.risk.level} /><span>{levelOf(f.risk.level).label}: {f.risk.reasons.join('; ')}</span></div>
                  ) : (
                    f.title !== null && <div className="text-[color:var(--text-muted)]">No longer on the radar</div>
                  )}
                  {f.note && <p className="mt-1 whitespace-pre-wrap">{f.note}</p>}
                  {f.outcome && <p className="mt-1 whitespace-pre-wrap text-[color:var(--text-muted)]">Outcome: {f.outcome}</p>}
                  <div className="mt-1 text-xs text-[color:var(--text-muted)]">
                    {f.assignee.id === myId ? `Asked by ${f.createdBy.name}` : f.assignee.name}
                    {f.dueDate && f.status === 'open' && `, due ${dayText(f.dueDate)}`}
                    {f.doneAt && `, done ${new Date(f.doneAt).toLocaleDateString()}`}
                  </div>
                </div>
                {f.canClose && <GhostButton onClick={() => setClosing(f)}>Mark done</GhostButton>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {closing && <Finish followUp={closing} onClose={() => setClosing(null)} onDone={() => { setClosing(null); reload(); }} />}
    </div>
  );
}

function Finish({ followUp, onClose, onDone }: { followUp: MyRiskFollowUp; onClose: () => void; onDone: () => void }) {
  const { token } = useAuth();
  const [outcome, setOutcome] = useState('');
  const [error, setError] = useState('');
  const finish = async () => {
    const r = await radarApi.finishFollowUp(followUp.id, outcome.trim(), token!);
    if (r.success) onDone();
    else setError(r.message ?? 'Could not save it');
  };
  return (
    <Modal title={`Finish: ${followUp.title ?? 'follow-up'}`} onClose={onClose} footer={<><GhostButton onClick={onClose}>Cancel</GhostButton><PrimaryButton onClick={finish}>Mark done</PrimaryButton></>}>
      <Field label="What came of it (optional)"><TextArea rows={3} maxLength={2000} value={outcome} onChange={(e) => setOutcome(e.target.value)} /></Field>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
    </Modal>
  );
}
