import { useEffect, useRef, useState } from 'react';
import { FiCalendar, FiChevronDown, FiRotateCcw, FiUsers } from 'react-icons/fi';
import { crmApi, type QuoteSimInput, type QuoteSimulation } from '../../lib/api';
import { PersonMultiSelect } from '../people/PersonSelect';
import { Link } from 'react-router-dom';
import { BAND, day, groupedIssues, issueText, marginMissingText, moneyIn } from './simulatorFormat';

const START = { delayWeeks: 0, contractors: 0, extraDiscountPercent: 0 };

/**
 * Quote simulator (AUT-107): can we deliver this, when, and will we make money? Recalculates as the lines, the
 * people or the sliders change. Costs and exact margins show only to people who may see hourly cost.
 */
export function QuoteSimulator({
  token,
  input,
  canReserve = false,
  onReserved,
  onSkills,
}: {
  token: string;
  input: QuoteSimInput;
  /** Offer "Reserve the team" (saved quotations only). */
  canReserve?: boolean;
  onReserved?: () => void;
  onSkills?: (skills: string[]) => void;
}) {
  const [what, setWhat] = useState(START);
  // People picked by hand, remembered with the line they were picked for: a changed line starts over.
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [openLine, setOpenLine] = useState<number | null>(null);
  const [sim, setSim] = useState<{ key: string; data: QuoteSimulation } | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  // AUT-377: one person for every line, or every line of one skill.
  const [bulkPerson, setBulkPerson] = useState('');
  const [bulkSkill, setBulkSkill] = useState('');

  const lineKey = (i: number) => `${i}|${input.lineItems[i]?.description}|${input.lineItems[i]?.skill ?? ''}`;
  const team = input.lineItems.map((_, i) => ({ line: i, userIds: picked[lineKey(i)] ?? [] })).filter((t) => t.userIds.length);
  const body: QuoteSimInput = { ...input, ...what, team };
  const key = JSON.stringify(body);
  const empty = input.lineItems.length === 0;

  const latest = useRef({ onSkills });
  useEffect(() => {
    latest.current = { onSkills };
  });
  useEffect(() => {
    if (empty) return;
    let alive = true;
    const t = window.setTimeout(() => {
      void crmApi.simulateQuote(JSON.parse(key) as QuoteSimInput, token).then((res) => {
        if (!alive) return;
        if (!res.success || !res.data) return setError((res as { message?: string }).message ?? 'Could not simulate this quotation.');
        setError('');
        setSim({ key, data: res.data });
        latest.current.onSkills?.(res.data.skills);
      });
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [key, empty, token]);

  const data = sim?.data;
  const stale = sim?.key !== key;
  const band = BAND[data?.totals.band ?? 'unknown'];
  const changed = what.delayWeeks + what.contractors + what.extraDiscountPercent > 0 || team.length > 0;

  async function reserve() {
    if (!input.quoteId) return;
    setSaving(true);
    setMessage('');
    const res = await crmApi.reserveQuoteTeam(input.quoteId, { team, delayWeeks: what.delayWeeks, contractors: what.contractors }, token);
    setSaving(false);
    if (!res.success) return setMessage((res as { message?: string }).message ?? 'Could not reserve the team.');
    setMessage('');
    onReserved?.();
  }

  const slider = (field: keyof typeof START, label: string, max: number, show: (n: number) => string) => (
    <label className="block">
      <span className="flex justify-between text-[12px]">
        <span className="text-[color:var(--text-muted)]">{label}</span>
        <span className="font-medium tabular-nums">{show(what[field])}</span>
      </span>
      <input
        type="range"
        min={0}
        max={max}
        value={what[field]}
        aria-label={label}
        aria-valuetext={show(what[field])}
        onChange={(e) => setWhat((w) => ({ ...w, [field]: Number(e.target.value) }))}
        className="w-full accent-[color:var(--accent)]"
      />
    </label>
  );

  return (
    <section aria-label="Quote simulator" className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] overflow-hidden">
      <div className="px-5 py-3 border-b border-[color:var(--border-subtle)] flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Can we deliver this?</h2>
        {changed && (
          <button type="button" className="inline-flex items-center gap-1 text-[12px] text-[color:var(--accent)] hover:underline" onClick={() => { setWhat(START); setPicked({}); }}>
            <FiRotateCcw size={12} /> Reset
          </button>
        )}
      </div>

      {empty ? (
        <p className="p-5 text-sm text-[color:var(--text-muted)]">Add a line with a skill and hours to see who could do it, when, and the margin.</p>
      ) : !data ? (
        <p className="p-5 text-sm text-[color:var(--text-muted)]">{error || 'Working it out…'}</p>
      ) : (
        <div className={`p-5 space-y-4 transition-opacity ${stale ? 'opacity-60' : ''}`} aria-busy={stale}>
          {error && <p className="text-sm text-red-400">{error}</p>}
          <div className={`rounded-xl border p-4 ${band.box}`}>
            <div className="flex items-baseline justify-between gap-3">
              <span className={`text-2xl font-bold tabular-nums ${band.text}`}>{data.totals.marginPercent != null ? `${data.totals.marginPercent}%` : band.label}</span>
              {data.totals.marginPercent != null && <span className={`text-[13px] font-medium ${band.text}`}>{band.label}</span>}
            </div>
            <p className="mt-1 text-[12px] text-[color:var(--text-muted)]">
              Target margin {data.targetMarginPercent}%, minimum {data.minimumMarginPercent}%
              {data.totals.cost != null && `. Cost ${moneyIn(data.totals.cost, data.currency)}, price ${moneyIn(data.totals.price, data.currency)} before tax`}
              {!data.canSeeCost && data.totals.band !== 'unknown' && '. Estimated from average costs'}
            </p>
            {data.totals.uncostedLines > 0 && data.totals.band !== 'unknown' && (
              <p className="mt-1 text-[12px] text-[color:var(--text-muted)]">
                Leaves out {data.totals.uncostedLines} line{data.totals.uncostedLines === 1 ? '' : 's'} without a known cost.
              </p>
            )}
            {data.approveBelowMinimum && (data.totals.band === 'low' || data.totals.band === 'loss') && <p className="mt-1 text-[12px] font-medium">Sending it will need approval.</p>}
            {data.totals.band === 'unknown' && (data.marginMissing ?? []).length > 0 && (
              <ul className="mt-1 space-y-0.5 text-[12px] text-[color:var(--text-muted)]">
                {data.marginMissing!.map((m) => (
                  <li key={m.code}>{marginMissingText(m)}</li>
                ))}
              </ul>
            )}
          </div>

          {data.nobodyHasSkills && (
            <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-[12px]">
              Nobody in this workspace has skills filled in yet, so no line can find someone.{' '}
              <Link to="/resources/team" className="text-[color:var(--accent)] hover:underline">Add skills in Resources</Link>.
            </p>
          )}
          {(() => {
            const groups = groupedIssues(data.lines, data.horizonEnd);
            return groups.length > 0 && !data.nobodyHasSkills ? (
              <ul className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-[12px]">
                {groups.map((g) => (
                  <li key={g.text}>
                    {g.count > 1 ? <span className="font-medium">{g.count} lines: </span> : null}
                    {g.text}
                  </li>
                ))}
              </ul>
            ) : null;
          })()}
          {(data.busy ?? []).filter((b) => b.bookings.length).map((b) => (
            <div key={b.userId} className="rounded-lg border border-[color:var(--border-subtle)] p-3 text-[12px] space-y-1">
              <p>
                <span className="font-medium">{b.name}</span> is booked {b.bookedPercent}% now.{' '}
                <Link to={`/resources/allocations?userId=${b.userId}`} className="text-[color:var(--accent)] hover:underline">See their bookings</Link>
              </p>
              <ul className="text-[color:var(--text-muted)]">
                {b.bookings.map((k, i) => (
                  <li key={i}>
                    {k.label}: {k.percent}%{k.soft ? ' tentative' : ''}, {day(k.start)} to {k.end ? day(k.end) : 'no end date'}
                  </li>
                ))}
              </ul>
            </div>
          ))}

          {(data.people ?? []).length > 0 && (
            <div className="flex flex-wrap items-end gap-2 text-[12px]">
              <label className="block">
                <span className="block text-[color:var(--text-muted)]">Put on</span>
                <select aria-label="Lines to assign" value={bulkSkill} onChange={(e) => setBulkSkill(e.target.value)} className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1">
                  <option value="">All lines</option>
                  {[...new Set(data.lines.map((l) => l.skill).filter(Boolean))].map((s) => (
                    <option key={s} value={s}>Lines for {s}</option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="block text-[color:var(--text-muted)]">Person</span>
                <select aria-label="Person for these lines" value={bulkPerson} onChange={(e) => setBulkPerson(e.target.value)} className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1">
                  <option value="">Choose…</option>
                  {data.people!.map((p) => (
                    <option key={p.userId} value={p.userId}>{p.name}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                disabled={!bulkPerson}
                className="rounded-md border border-[color:var(--border-subtle)] px-2 py-1 disabled:opacity-50"
                onClick={() =>
                  setPicked((p) => {
                    const next = { ...p };
                    data.lines.forEach((l) => {
                      if (!bulkSkill || l.skill === bulkSkill) next[lineKey(l.index)] = [bulkPerson];
                    });
                    return next;
                  })
                }
              >
                Assign
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <p className="text-[11px] text-[color:var(--text-muted)] inline-flex items-center gap-1"><FiCalendar size={11} /> Earliest start</p>
              <p className="text-base font-semibold">{day(data.start, true)}</p>
            </div>
            <div>
              <p className="text-[11px] text-[color:var(--text-muted)] inline-flex items-center gap-1"><FiCalendar size={11} /> Delivered by</p>
              <p className="text-base font-semibold">{data.end ? day(data.end, true) : 'Not known yet'}</p>
            </div>
          </div>

          <div className="space-y-3">
            {slider('delayWeeks', 'Start later', 12, (n) => (n ? `${n} week${n === 1 ? '' : 's'}` : 'As soon as possible'))}
            {slider('contractors', 'Add contractors', 5, (n) => (n ? String(n) : 'None'))}
            {what.contractors > 0 && !data.contractorCostKnown && (
              <p className="text-[12px] text-amber-500">What a contractor costs isn't set, or has no exchange rate, so their lines have no margin. CRM settings has the cost.</p>
            )}
            {slider('extraDiscountPercent', 'Extra discount', 50, (n) => (n ? `${n}%` : 'None'))}
          </div>

          <ul className="divide-y divide-[color:var(--border-subtle)] border-y border-[color:var(--border-subtle)]">
            {data.lines.map((l) => {
              const issue = issueText(l, data.horizonEnd);
              const b = BAND[l.band];
              const open = openLine === l.index;
              const names = [...l.team.filter((t) => t.hours > 0).map((t) => t.name), ...(l.contractorHours > 0 ? ['contractor'] : [])];
              return (
                <li key={l.index} className="py-2.5">
                  <button type="button" aria-expanded={open} onClick={() => setOpenLine(open ? null : l.index)} className="w-full text-left flex items-start gap-2">
                    <span className={`mt-1.5 h-2 w-2 rounded-full shrink-0 ${b.dot}`} title={b.label} />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium truncate">{l.description || `Line ${l.index + 1}`}</span>
                      <span className="block text-[12px] text-[color:var(--text-muted)]">
                        {[names.join(', '), l.hours > 0 ? `${l.hours} h` : '', l.start && l.end ? `${day(l.start)} to ${day(l.end)}` : ''].filter(Boolean).join(' · ')}
                      </span>
                      {issue && <span className="block text-[12px] text-amber-500">{issue}</span>}
                    </span>
                    <span className={`text-[12px] font-medium tabular-nums shrink-0 ${b.text}`}>{l.marginPercent != null ? `${l.marginPercent}%` : l.issue ? '' : b.label}</span>
                    <FiChevronDown className={`mt-1 shrink-0 text-[color:var(--text-muted)] transition-transform ${open ? 'rotate-180' : ''}`} />
                  </button>
                  {open && (
                    <div className="mt-2 pl-4 space-y-2">
                      <PersonMultiSelect
                        size="sm"
                        aria-label={`People for ${l.description || `line ${l.index + 1}`}`}
                        placeholder="Choose people yourself…"
                        values={picked[lineKey(l.index)] ?? []}
                        onChange={(ids) => setPicked((p) => ({ ...p, [lineKey(l.index)]: ids }))}
                        people={[...l.candidates.map((c) => ({ id: c.userId, name: c.name })), ...(data.people ?? []).filter((p) => !l.candidates.some((c) => c.userId === p.userId)).map((p) => ({ id: p.userId, name: p.name }))]}
                      />
                      <ul className="space-y-1 text-[12px]">
                        {l.candidates.slice(0, 6).map((c) => (
                          <li key={c.userId} className="flex justify-between gap-3">
                            <span className="truncate">{c.name}</span>
                            <span className="text-[color:var(--text-muted)] tabular-nums whitespace-nowrap">
                              {Math.round(c.freeHours)} h free in 4 weeks, {c.finish ? `done ${day(c.finish)}` : 'too busy'}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {data.canSeeCost && l.cost != null && (
                        <p className="text-[12px] text-[color:var(--text-muted)]">
                          Cost {moneyIn(l.cost, data.currency)}
                          {l.team.filter((t) => t.hourlyCost != null).map((t) => `, ${t.name} ${moneyIn(t.hourlyCost!, data.currency)}/h`).join('')}
                        </p>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {canReserve && input.quoteId ? (
            <div className="space-y-2">
              <button
                type="button"
                disabled={saving || stale || !data.lines.some((l) => l.team.some((t) => t.hours > 0))}
                onClick={() => void reserve()}
                className="btn-primary w-full h-9 rounded-lg text-sm inline-flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <FiUsers /> {saving ? 'Reserving…' : 'Reserve the team'}
              </button>
              <p className="text-[12px] text-[color:var(--text-muted)]">Books these people tentatively. The booking becomes firm when the deal is won and goes away if it is lost.</p>
              {message && <p role="alert" className="text-sm text-red-400">{message}</p>}
            </div>
          ) : (
            !input.quoteId && <p className="text-[12px] text-[color:var(--text-muted)]">Save the quotation to reserve this team.</p>
          )}
        </div>
      )}
    </section>
  );
}
