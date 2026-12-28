import { useCallback, useEffect, useState } from 'react';
import { FiArrowDown, FiArrowUp, FiPlus, FiTrash2 } from 'react-icons/fi';
import { useAuth } from '../../contexts/useAuth';
import { api, crmApi, type CrmTerritory, type CrmTerritoryInput, type User } from '../../lib/api';
import { PersonMultiSelect, toPeople } from '../../components/people';
import { btnPrimary, btnSecondary, errorOf, inputCls } from './crmFormat';
import { allLeadCompanySizes, leadCompanySizes } from './leadCatalog';
import { CountryMultiSelect, RegionMultiSelect, findCountry, useCountries } from '../../components/places';

type Draft = Omit<CrmTerritoryInput, 'match'> & {
  _id?: string;
  /** Country codes (AUT-258) and region codes (AUT-259); older text values stay as they were saved. */
  countries: string[];
  regions: string[];
  industriesText: string;
  companySizes: string[];
  leadCount?: number;
  dealCount?: number;
};

const split = (s: string) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))];
const toDraft = (t: CrmTerritory): Draft => ({
  _id: t._id,
  name: t.name,
  description: t.description ?? '',
  color: t.color ?? '',
  active: t.active !== false,
  countries: t.match.countries,
  regions: t.match.regions,
  industriesText: t.match.industries.join(', '),
  companySizes: t.match.companySizes,
  ownerIds: t.ownerIds.map((o) => o._id),
  teamIds: t.teamIds.map((x) => x._id),
  leadCount: t.leadCount,
  dealCount: t.dealCount,
});
const toInput = (d: Draft): CrmTerritoryInput => ({
  name: d.name,
  description: d.description,
  color: d.color,
  active: d.active,
  match: { countries: d.countries, regions: d.regions, industries: split(d.industriesText), companySizes: d.companySizes },
  ownerIds: d.ownerIds,
  teamIds: d.teamIds,
});
const blank = (): Draft => ({ name: '', description: '', color: '', active: true, countries: [], regions: [], industriesText: '', companySizes: [], ownerIds: [], teamIds: [] });

/** Sales territories (AUT-47): matching rules and owners, in matching order. */
export default function TerritoriesSection({ onError }: { onError: (m: string) => void }) {
  const { token } = useAuth();
  const [list, setList] = useState<Draft[] | null>(null);
  const [people, setPeople] = useState<User[]>([]);
  const [teams, setTeams] = useState<Array<{ _id: string; name: string }>>([]);
  const [editing, setEditing] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const countries = useCountries(token);

  const load = useCallback(async () => {
    if (!token) return;
    const r = await crmApi.listTerritories(token);
    if (!r.success || !Array.isArray(r.data)) return onError(errorOf(r, 'Could not load territories.'));
    setList(r.data.map(toDraft));
  }, [token, onError]);

  useEffect(() => {
    if (!token) return;
    void crmApi.listTerritories(token).then((r) => {
      if (!r.success || !Array.isArray(r.data)) return onError(errorOf(r, 'Could not load territories.'));
      setList(r.data.map(toDraft));
    });
    void api.get<User[]>('/core/people', token).then((r) => setPeople(Array.isArray(r.data) ? r.data : []));
    void crmApi.leadAssignment(token).then((r) => setTeams(r.success && r.data ? r.data.teams : []));
  }, [token, onError]);

  if (!list) return null;

  const flash = (m: string) => {
    setNote(m);
    setTimeout(() => setNote(''), 4000);
  };

  const save = async () => {
    if (!token || !editing) return;
    setBusy(true);
    const r = editing._id ? await crmApi.updateTerritory(editing._id, toInput(editing), token) : await crmApi.createTerritory(toInput(editing), token);
    setBusy(false);
    if (!r.success) return onError(errorOf(r, 'Could not save the territory.'));
    setEditing(null);
    await load();
    flash('Saved. Leads and deals were matched again.');
  };

  const remove = async (d: Draft) => {
    if (!token || !d._id) return;
    if (!window.confirm(`Delete territory ${d.name}? Its leads and deals, including any set by hand, will be matched again.`)) return;
    const r = await crmApi.deleteTerritory(d._id, token);
    if (!r.success) return onError(errorOf(r, 'Could not delete the territory.'));
    await load();
  };

  const move = async (i: number, by: number) => {
    if (!token) return;
    const next = [...list];
    const [d] = next.splice(i, 1);
    next.splice(i + by, 0, d);
    setList(next);
    const r = await crmApi.reorderTerritories(next.map((x) => x._id!).filter(Boolean), token);
    if (!r.success) return onError(errorOf(r, 'Could not reorder territories.'));
    if (Array.isArray(r.data)) setList(r.data.map(toDraft));
  };

  const recalc = async () => {
    if (!token) return;
    const r = await crmApi.recalculateTerritories(token);
    if (!r.success || !r.data) return onError(errorOf(r, 'Could not match territories.'));
    await load();
    flash(`Matched again: ${r.data.leads} lead${r.data.leads === 1 ? '' : 's'} and ${r.data.deals} deal${r.data.deals === 1 ? '' : 's'} changed territory.`);
  };

  const set = (patch: Partial<Draft>) => editing && setEditing({ ...editing, ...patch });
  const nameOf = (id: string, rows: Array<{ _id: string; name?: string }>) => rows.find((r) => r._id === id)?.name ?? 'Unknown';

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="font-semibold">Sales territories</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            A lead belongs to the first territory in this list that it matches, and a deal takes its lead's territory (or its account's). A territory set by hand on a lead or deal is kept. Owners with the territory CRM scope see the territory's leads and deals.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" className={btnSecondary} onClick={recalc} disabled={!list.length}>Match again</button>
          <button type="button" className={btnPrimary} onClick={() => setEditing(blank())}>
            <FiPlus /> New territory
          </button>
        </div>
      </div>
      {note && <p className="text-xs text-emerald-500">{note}</p>}

      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] divide-y divide-[color:var(--border-subtle)]">
        {list.length === 0 && <p className="p-4 text-sm text-[color:var(--text-muted)]">No territories yet.</p>}
        {list.map((d, i) => {
          const rules = [
            d.countries.length && `Countries: ${d.countries.map((c) => findCountry(countries, c)?.name ?? c).join(', ')}`,
            d.regions.length && `Regions: ${d.regions.join(', ')}`,
            d.industriesText && `Industries: ${d.industriesText}`,
            d.companySizes.length && `Size: ${d.companySizes.map((s) => allLeadCompanySizes().find((x) => x.id === s)?.label ?? s).join(', ')}`,
          ].filter(Boolean);
          const owners = [...d.ownerIds.map((o) => nameOf(o, people)), ...d.teamIds.map((t) => `${nameOf(t, teams)} (team)`)];
          return (
            <div key={d._id} className={`flex flex-wrap items-start gap-3 p-4 ${d.active ? '' : 'opacity-60'}`}>
              <span className="mt-1 h-3 w-3 shrink-0 rounded-full" style={{ background: d.color || 'var(--accent)' }} />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {i + 1}. {d.name} {!d.active && <span className="text-xs text-[color:var(--text-muted)]">(inactive)</span>}
                </p>
                <p className="text-xs text-[color:var(--text-muted)]">{rules.length ? rules.join(' · ') : 'Matches every lead (catch-all)'}</p>
                <p className="text-xs text-[color:var(--text-muted)]">
                  Owners: {owners.length ? owners.join(', ') : 'none'} · {d.leadCount ?? 0} leads · {d.dealCount ?? 0} deals
                </p>
              </div>
              <div className="flex items-center gap-1 text-sm">
                <button type="button" disabled={i === 0} onClick={() => move(i, -1)} className="p-1 disabled:opacity-30" aria-label="Move up"><FiArrowUp /></button>
                <button type="button" disabled={i === list.length - 1} onClick={() => move(i, 1)} className="p-1 disabled:opacity-30" aria-label="Move down"><FiArrowDown /></button>
                <button type="button" className="px-2 text-[color:var(--accent)]" onClick={() => setEditing({ ...d })}>Edit</button>
                <button type="button" className="p-1 text-red-400" onClick={() => remove(d)} aria-label="Delete territory"><FiTrash2 /></button>
              </div>
            </div>
          );
        })}
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setEditing(null)}>
          <div className="w-full max-w-2xl space-y-3 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-semibold">{editing._id ? 'Edit territory' : 'New territory'}</h3>
            <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-[color:var(--text-muted)]">Name</span>
                <input className={inputCls} value={editing.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. GCC" />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="font-medium text-[color:var(--text-muted)]">Colour</span>
                <input type="color" className="h-9 w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent" value={editing.color || '#6366f1'} onChange={(e) => set({ color: e.target.value })} />
              </label>
            </div>
            <p className="text-xs text-[color:var(--text-muted)]">Matching rules. Leave a field empty to match anything. Countries and regions match by their codes, so UAE, AE and United Arab Emirates are one.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1 text-xs">
                <span className="font-medium text-[color:var(--text-muted)]">Countries</span>
                <CountryMultiSelect token={token} value={editing.countries} onChange={(next) => set({ countries: next })} inputClass={inputCls} />
              </div>
              <div className="space-y-1 text-xs">
                <span className="font-medium text-[color:var(--text-muted)]">Regions / states</span>
                <RegionMultiSelect token={token} countries={editing.countries} value={editing.regions} onChange={(next) => set({ regions: next })} inputClass={inputCls} />
              </div>
              {(
                [
                  ['industriesText', 'Industries', 'Retail, Banking'],
                ] as const
              ).map(([key, label, ph]) => (
                <label key={key} className="block space-y-1 text-xs">
                  <span className="font-medium text-[color:var(--text-muted)]">{label}</span>
                  <input className={inputCls} value={editing[key]} onChange={(e) => set({ [key]: e.target.value } as Partial<Draft>)} placeholder={ph} />
                </label>
              ))}
              <div className="space-y-1 text-xs">
                <span className="font-medium text-[color:var(--text-muted)]">Company size</span>
                <div className="flex flex-wrap gap-1.5">
                  {leadCompanySizes(editing.companySizes).map((o) => {
                    const on = editing.companySizes.includes(o.id);
                    return (
                      <button
                        key={o.id}
                        type="button"
                        onClick={() => set({ companySizes: on ? editing.companySizes.filter((x) => x !== o.id) : [...editing.companySizes, o.id] })}
                        className={`rounded-full border px-2.5 py-0.5 transition ${on ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
                      >
                        {o.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="space-y-1 text-xs">
              <span className="font-medium text-[color:var(--text-muted)]">Owners</span>
              <PersonMultiSelect values={editing.ownerIds} onChange={(ownerIds) => set({ ownerIds })} people={toPeople(people)} placeholder="Add people who own this territory…" aria-label="Territory owners" />
            </div>
            <div className="space-y-1 text-xs">
              <span className="font-medium text-[color:var(--text-muted)]">Owning teams (members and team leads)</span>
              <div className="flex flex-wrap gap-1.5">
                {teams.map((t) => {
                  const on = editing.teamIds.includes(t._id);
                  return (
                    <button
                      key={t._id}
                      type="button"
                      onClick={() => set({ teamIds: on ? editing.teamIds.filter((x) => x !== t._id) : [...editing.teamIds, t._id] })}
                      className={`rounded-full border px-2.5 py-0.5 transition ${on ? 'border-[color:var(--accent)] text-[color:var(--accent)]' : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)]'}`}
                    >
                      {t.name}
                    </button>
                  );
                })}
                {teams.length === 0 && <span className="text-[color:var(--text-muted)]">No teams yet (Resources → Teams).</span>}
              </div>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={editing.active} onChange={(e) => set({ active: e.target.checked })} /> Active (inactive territories match nothing)
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className={btnSecondary} onClick={() => setEditing(null)}>Cancel</button>
              <button type="button" className={btnPrimary} onClick={save} disabled={busy || !editing.name.trim()}>{busy ? 'Saving…' : 'Save territory'}</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
