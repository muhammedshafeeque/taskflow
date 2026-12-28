import { useEffect, useState } from 'react';
import { FiArrowDown, FiArrowUp, FiPlus, FiTrash2 } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { crmApi, type CrmAssignmentRule, type CrmAssignmentSettings } from '../../lib/api';
import { btnPrimary, btnSecondary, errorOf, inputCls } from './crmFormat';
import { leadCompanySizes, leadServices, leadSources } from './leadCatalog';
import { useTerritories } from './territoryHooks';
import { CountryMultiSelect } from '../../components/places';

type Draft = CrmAssignmentRule & { industriesText: string };
type ListKey = 'sources' | 'serviceInterests' | 'companySizes' | 'territories';

const toDraft = (r: CrmAssignmentRule): Draft => ({ ...r, match: { ...r.match, territories: r.match.territories ?? [] }, industriesText: r.match.industries.join(', ') });
const splitList = (s: string) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];

/** Automatic lead assignment rules (AUT-46): first enabled matching rule hands a new lead to someone in its team. */
export default function LeadAssignmentSection({ onError }: { onError: (m: string) => void }) {
  const { token } = useAuth();
  const [rules, setRules] = useState<Draft[] | null>(null);
  const [teams, setTeams] = useState<CrmAssignmentSettings['teams']>([]);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const territories = useTerritories();

  const apply = (d: CrmAssignmentSettings) => {
    setRules(d.rules.map(toDraft));
    setTeams(d.teams);
  };

  useEffect(() => {
    if (!token) return;
    void crmApi.leadAssignment(token).then((r) => {
      if (!r.success || !r.data) return onError(errorOf(r, 'Could not load lead assignment rules.'));
      apply(r.data);
    });
  }, [token, onError]);

  if (!rules) return null;

  const set = (i: number, patch: Partial<Draft>) => setRules(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const toggle = (i: number, key: ListKey, value: string) => {
    const list = rules[i].match[key] ?? [];
    set(i, { match: { ...rules[i].match, [key]: list.includes(value) ? list.filter((x) => x !== value) : [...list, value] } });
  };
  const move = (i: number, by: number) => {
    const next = [...rules];
    const [r] = next.splice(i, 1);
    next.splice(i + by, 0, r);
    setRules(next);
  };
  const flash = (m: string) => {
    setNote(m);
    setTimeout(() => setNote(''), 4000);
  };

  const save = async () => {
    if (!token) return;
    setSaving(true);
    const payload: CrmAssignmentRule[] = rules.map((r) => ({
      _id: r._id,
      name: r.name,
      enabled: r.enabled,
      teamId: r.teamId,
      method: r.method,
      match: { ...r.match, industries: splitList(r.industriesText) },
    }));
    const r = await crmApi.saveLeadAssignment(payload, token);
    setSaving(false);
    if (!r.success || !r.data) return onError(errorOf(r, 'Could not save lead assignment rules.'));
    apply(r.data);
    flash('Saved');
  };

  const run = async () => {
    if (!token) return;
    const r = await crmApi.runLeadAssignment(token);
    if (!r.success || !r.data) return onError(errorOf(r, 'Could not assign leads.'));
    flash(`Assigned ${r.data.assigned} lead${r.data.assigned === 1 ? '' : 's'}${r.data.unmatched ? `; ${r.data.unmatched} matched no rule or had nobody available` : ''}`);
  };

  const chips = (i: number, key: ListKey, options: readonly { id: string; label: string }[]) => (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = (rules[i].match[key] ?? []).includes(o.id);
        return (
          <button
            key={o.id}
            type="button"
            onClick={() => toggle(i, key, o.id)}
            className={`rounded-full border px-2.5 py-0.5 text-xs transition ${on ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="font-semibold">Lead assignment</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            New leads without an owner, whether people create them or they are captured automatically, go to the first enabled rule that matches. A condition left empty matches any lead. Only active members of the rule's team can be picked.
          </p>
        </div>
        <button type="button" className={btnSecondary} onClick={run} disabled={!rules.length} title="Apply the saved rules to open leads that have no owner">
          Assign unassigned leads now
        </button>
      </div>

      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-4 space-y-3">
        {rules.length === 0 && <p className="text-sm text-[color:var(--text-muted)]">No rules yet, so new leads stay unassigned unless someone picks an owner.</p>}
        {rules.map((r, i) => {
          const team = teams.find((t) => t._id === r.teamId);
          return (
            <div key={r._id ?? `new-${i}`} className={`rounded-xl border border-[color:var(--border-subtle)] p-3 space-y-3 ${r.enabled ? '' : 'opacity-60'}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-[color:var(--text-muted)] w-5">{i + 1}.</span>
                <input className={`${inputCls} flex-1 min-w-[10rem]`} value={r.name} maxLength={80} onChange={(e) => set(i, { name: e.target.value })} aria-label="Rule name" />
                <label className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={r.enabled} onChange={(e) => set(i, { enabled: e.target.checked })} /> Enabled
                </label>
                <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="p-1 disabled:opacity-30" aria-label="Move up"><FiArrowUp /></button>
                <button type="button" disabled={i === rules.length - 1} onClick={() => move(i, 1)} className="p-1 disabled:opacity-30" aria-label="Move down"><FiArrowDown /></button>
                <button type="button" onClick={() => setRules(rules.filter((_, j) => j !== i))} className="p-1 text-red-400" aria-label="Remove rule"><FiTrash2 /></button>
              </div>
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-xs font-medium text-[color:var(--text-muted)]">Source</span>
                  {chips(i, 'sources', leadSources(r.match.sources))}
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-[color:var(--text-muted)]">Service interest (any of)</span>
                  {chips(i, 'serviceInterests', leadServices(r.match.serviceInterests))}
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-[color:var(--text-muted)]">Countries</span>
                  {/* Saved as codes (AUT-258): a rule for UAE takes leads in United Arab Emirates. */}
                  <CountryMultiSelect token={token} value={r.match.countries} onChange={(next) => set(i, { match: { ...r.match, countries: next } })} inputClass={inputCls} />
                </div>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-[color:var(--text-muted)]">Industries (comma separated)</span>
                  <input className={inputCls} value={r.industriesText} onChange={(e) => set(i, { industriesText: e.target.value })} placeholder="Any industry" />
                </label>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-[color:var(--text-muted)]">Company size</span>
                  {chips(i, 'companySizes', leadCompanySizes(r.match.companySizes))}
                </div>
                {territories.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-xs font-medium text-[color:var(--text-muted)]">Sales territory</span>
                    {chips(i, 'territories', territories.map((t) => ({ id: t._id, label: t.name })))}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--border-subtle)] pt-3 text-sm">
                <span>Assign to</span>
                <select className={`${inputCls} w-auto`} value={r.teamId} onChange={(e) => set(i, { teamId: e.target.value })} aria-label="Team">
                  <option value="">Choose team…</option>
                  {teams.map((t) => (
                    <option key={t._id} value={t._id}>{t.name}</option>
                  ))}
                </select>
                <select className={`${inputCls} w-auto`} value={r.method} onChange={(e) => set(i, { method: e.target.value as Draft['method'] })} aria-label="Method">
                  <option value="round_robin">in turn (round robin)</option>
                  <option value="least_open">whoever has the fewest open leads</option>
                </select>
                {team && (
                  <span className={`text-xs ${team.availablePeople ? 'text-[color:var(--text-muted)]' : 'text-amber-400'}`}>
                    {team.availablePeople ? `${team.availablePeople} active ${team.availablePeople === 1 ? 'person' : 'people'}` : 'Nobody active in this team, so the rule is skipped'}
                  </span>
                )}
              </div>
            </div>
          );
        })}
        {teams.length === 0 && <p className="text-xs text-amber-400">There are no teams yet. Rules assign within a team, so create teams under Resources → Teams first.</p>}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={btnSecondary}
            onClick={() =>
              setRules([...rules, toDraft({ name: `Rule ${rules.length + 1}`, enabled: true, teamId: teams[0]?._id ?? '', method: 'round_robin', match: { sources: [], serviceInterests: [], countries: [], industries: [], companySizes: [], territories: [] } })])
            }
          >
            <FiPlus /> Add rule
          </button>
          <button type="button" className={btnPrimary} onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save assignment rules'}
          </button>
          {note && <span className="text-xs text-emerald-500">{note}</span>}
        </div>
      </div>
    </section>
  );
}
