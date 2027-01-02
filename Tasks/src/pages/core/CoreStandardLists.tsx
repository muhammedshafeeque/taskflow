import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { coreApi, type IfscStatus, type PostalCountries, type ReferenceDataSet, type ReferenceJob, type ReferenceLoadResult, type UnconvertedPhones, type UnmatchedIndustries, type UnmatchedPlace } from '../../lib/api';
import { INDUSTRY_LIST } from '../../components/industries';
import { activeChoices } from '../../lib/pickLists';
import { useCountries } from '../../components/placesData';
import { useLoad } from '../../lib/useLoad';
import PublicHolidaysList from './PublicHolidaysList';

const card = 'rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)]';
const btn = 'h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 text-[12px] font-medium hover:bg-[color:var(--bg-elevated)] disabled:opacity-50';
const btnMain = 'btn-primary h-8 rounded-md px-3 text-[12px] font-medium disabled:opacity-50';
const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleString() : '');

function Summary({ r }: { r: ReferenceLoadResult }) {
  const parts = [
    `${r.added} to add`,
    `${r.updated} to update`,
    r.retired ? `${r.retired} to mark retired` : '',
    r.restored ? `${r.restored} back in the list` : '',
    r.kept ? `${r.kept} changed by people, kept as they are` : '',
    `${r.unchanged} unchanged`,
  ].filter(Boolean);
  return (
    <div className="space-y-1 text-[12px]">
      <p>{parts.join(' · ')}</p>
      {r.examples.added.length > 0 && <p className="text-[color:var(--text-muted)]">Added, for example: {r.examples.added.join(', ')}</p>}
      {r.examples.updated.length > 0 && (
        <p className="text-[color:var(--text-muted)]">Updated, for example: {r.examples.updated.map((u) => `${u.key} (${u.fields.join(', ')})`).join('; ')}</p>
      )}
      {r.examples.retired.length > 0 && <p className="text-[color:var(--text-muted)]">No longer in the source, kept and marked retired: {r.examples.retired.join(', ')}</p>}
    </div>
  );
}

/** The lists people can add their own entries to, and rename entries in (AUT-361). */
const EDITABLE: Record<string, { label: string; keyLabel: string; keyHint: string }> = {
  currencies: { label: 'currency', keyLabel: 'Code', keyHint: 'KWD' },
  countries: { label: 'country', keyLabel: 'Code', keyHint: 'KW' },
  regions: { label: 'region', keyLabel: 'Code', keyHint: 'IN-KL' },
};
const input = 'h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 text-[12px]';

function ListEntries({ set, token }: { set: ReferenceDataSet; token: string }) {
  const meta = EDITABLE[set.id];
  const [mode, setMode] = useState<'' | 'add' | 'rename'>('');
  const [f, setF] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (!meta) return null;
  const field = (k: string, label: string, hint = '', width = 'w-28') => (
    <label className="flex flex-col gap-0.5 text-[11px] text-[color:var(--text-muted)]">
      {label}
      <input className={`${input} ${width}`} value={f[k] ?? ''} placeholder={hint} onChange={(e) => setF((x) => ({ ...x, [k]: e.target.value }))} />
    </label>
  );
  async function save() {
    setBusy(true);
    setError('');
    setNote('');
    const r =
      mode === 'add'
        ? await coreApi.addListEntry(set.id, f, token)
        : await coreApi.renameListEntry(set.id, f.key ?? '', { name: f.name || undefined, ...(set.id === 'currencies' && f.symbol ? { symbol: f.symbol } : {}) }, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save it');
    setNote(mode === 'add' ? `Added. Loading the list again keeps this ${meta.label}.` : 'Renamed. Loading the list again keeps the new name.');
    setF({});
  }
  return (
    <div className="space-y-2 border-t border-[color:var(--border-subtle)] pt-2">
      <div className="flex gap-1.5">
        <button type="button" className={btn} onClick={() => { setMode(mode === 'add' ? '' : 'add'); setF({}); setNote(''); setError(''); }}>
          Add a {meta.label}
        </button>
        <button type="button" className={btn} onClick={() => { setMode(mode === 'rename' ? '' : 'rename'); setF({}); setNote(''); setError(''); }}>
          Rename a {meta.label}
        </button>
      </div>
      {mode && (
        <div className="flex flex-wrap items-end gap-2">
          {mode === 'rename' && field('key', meta.keyLabel, meta.keyHint, 'w-24')}
          {mode === 'add' && set.id === 'currencies' && (
            <>
              {field('code', 'Code', 'ZZP', 'w-20')}
              {field('name', 'Name', 'Our points', 'w-44')}
              {field('symbol', 'Symbol', 'P', 'w-16')}
              {field('decimalDigits', 'Decimal places', '2', 'w-24')}
              {field('countryCodes', 'Countries', 'KW, BH', 'w-28')}
            </>
          )}
          {mode === 'add' && set.id === 'countries' && (
            <>
              {field('iso2', 'Code', 'QZ', 'w-16')}
              {field('iso3', '3-letter code', 'QZQ', 'w-24')}
              {field('name', 'Name', '', 'w-44')}
              {field('currencyCode', 'Currency', 'EUR', 'w-20')}
            </>
          )}
          {mode === 'add' && set.id === 'regions' && (
            <>
              {field('countryCode', 'Country', 'IN', 'w-16')}
              {field('code', 'Code', 'AB', 'w-20')}
              {field('name', 'Name', '', 'w-44')}
              {field('type', 'Type', 'state', 'w-24')}
            </>
          )}
          {mode === 'rename' && field('name', 'New name', '', 'w-44')}
          {mode === 'rename' && set.id === 'currencies' && field('symbol', 'New symbol', '', 'w-20')}
          <button type="button" className={btnMain} disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : mode === 'add' ? 'Add' : 'Rename'}
          </button>
        </div>
      )}
      {note && <p className="text-[12px] text-emerald-600 dark:text-emerald-400">{note}</p>}
      {error && <p role="alert" className="text-[12px] text-rose-500">{error}</p>}
    </div>
  );
}

function DataSetRow({ set, token, onDone }: { set: ReferenceDataSet; token: string; onDone: () => void }) {
  const [preview, setPreview] = useState<ReferenceLoadResult | null>(null);
  const [job, setJob] = useState<ReferenceJob | null>(set.job);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function check() {
    setBusy(true);
    setError('');
    const r = await coreApi.previewReferenceData(set.id, token);
    setBusy(false);
    if (r.success && r.data) setPreview(r.data);
    else setError(r.message ?? 'Could not work out what would change');
  }

  function follow(j: ReferenceJob) {
    setJob(j);
    if (j.status !== 'running') {
      if (j.status === 'failed') setError(j.error ?? 'Loading failed');
      setPreview(null);
      onDone();
      return;
    }
    timer.current = setTimeout(async () => {
      const r = await coreApi.referenceJob(j.id, token);
      if (r.success && r.data) follow(r.data);
      else setError(r.message ?? 'Lost track of the load. Reload the page to see where it is.');
    }, 800);
  }

  async function load() {
    setBusy(true);
    setError('');
    const r = await coreApi.loadReferenceData(set.id, token);
    setBusy(false);
    if (r.success && r.data) follow(r.data);
    else setError(r.message ?? 'Loading failed');
  }

  const running = job?.status === 'running';
  const action = !set.loaded ? 'Load' : set.updateAvailable ? 'Update' : 'Load again';
  return (
    <div className="p-4 space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-[color:var(--text-primary)]">
            {set.name}{' '}
            <span className="text-[11px] font-normal text-[color:var(--text-muted)]">{set.scope === 'server' ? 'shared by the whole server' : 'this workspace'}</span>
          </p>
          <p className="text-[12px] text-[color:var(--text-muted)]">{set.description}</p>
          <p className="mt-1 text-[12px] text-[color:var(--text-muted)]">
            {set.rows} rows saved · shipped file {set.fileVersion} with {set.fileRows} rows, from{' '}
            <a href={set.source.url} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
              {set.source.name}
            </a>{' '}
            ({set.source.licence})
          </p>
          <p className="text-[12px] text-[color:var(--text-muted)]">
            {set.loaded
              ? `Loaded: version ${set.loaded.version}, ${fmtDate(set.loaded.at)}${set.updateAvailable ? '. A newer version is shipped.' : ''}`
              : set.rows
                ? 'These rows were added before the shipped list, with no source or version. Check what an update would change.'
                : 'Not loaded yet.'}
          </p>
        </div>
        {set.canLoad && (
          <div className="flex gap-1.5">
            <button type="button" className={btn} disabled={busy || running} onClick={() => void check()}>
              Check what changes
            </button>
            <button type="button" className={btnMain} disabled={busy || running || !preview} title={preview ? '' : 'Check what changes first'} onClick={() => void load()}>
              {running ? 'Loading…' : action}
            </button>
          </div>
        )}
      </div>
      {preview && !running && (
        <div className="rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)]/50 p-3">
          <Summary r={preview} />
          <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">Rows people added and fields people changed stay as they are. Whether a row is switched on never changes.</p>
        </div>
      )}
      {running && job && (
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded-full bg-[color:var(--bg-page)]">
            <div className="h-full bg-[color:var(--accent)] transition-all" style={{ width: `${job.total ? Math.round((job.done / job.total) * 100) : 0}%` }} />
          </div>
          <p className="text-[11px] text-[color:var(--text-muted)]">
            {job.done} of {job.total}
          </p>
        </div>
      )}
      {job?.status === 'done' && job.result && (
        <p className="text-[12px] text-emerald-600 dark:text-emerald-400">
          Done: {job.result.added} added, {job.result.updated} updated{job.result.retired ? `, ${job.result.retired} marked retired` : ''}.
        </p>
      )}
      {error && <p role="alert" className="text-[12px] text-rose-500">{error}</p>}
      {set.canLoad && <ListEntries set={set} token={token} />}
      {!set.canLoad && <p className="text-[11px] text-[color:var(--text-muted)]">{set.scope === 'server' ? 'Only a platform administrator can load or update this list.' : 'You can see this list but not load it.'}</p>}
    </div>
  );
}

function UnmatchedPlaces({ token }: { token: string }) {
  const [rows, setRows] = useState<UnmatchedPlace[] | null>(null);
  const [note, setNote] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await coreApi.unmatchedPlaces(token);
    if (active()) setRows(r.success && Array.isArray(r.data) ? r.data : []);
  });
  async function matchAgain() {
    setNote('');
    const r = await coreApi.matchPlaces(token);
    if (r.success && r.data) {
      setRows(r.data.unmatched);
      setNote(`Matched ${r.data.matched.leads} leads and ${r.data.matched.companies} company profile${r.data.matched.companies === 1 ? '' : 's'}.`);
    } else reload();
  }
  if (rows === null) return null;
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">Countries and regions saved as text</h2>
          <p className="text-[12px] text-[color:var(--text-muted)]">
            Records keep what people typed. Where it matched a country or region for certain, its code was saved beside it. These did not match: correct them on the record, or add the spelling to the list.
          </p>
        </div>
        <button type="button" className={btn} onClick={() => void matchAgain()}>
          Match again
        </button>
      </div>
      {note && <p className="text-[12px] text-emerald-600 dark:text-emerald-400">{note}</p>}
      {rows.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">Everything matched.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-[12px]">
          {rows.map((r, i) => (
            <li key={`${r.where}-${r.field}-${r.value}-${r.name ?? ''}-${i}`} className="flex flex-wrap justify-between gap-2 py-1.5">
              <span>
                <span className="font-medium">{r.value}</span> <span className="text-[color:var(--text-muted)]">({r.field})</span>
              </span>
              <span className="text-[color:var(--text-muted)]">
                {r.where === 'lead' ? `${r.count} lead${r.count === 1 ? '' : 's'}` : r.where === 'company' ? 'Company profile' : `${r.where}: ${r.name}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Industry text that names no industry yet (AUT-263): join each one to an industry from the list. */
function UnmatchedIndustryText({ token }: { token: string }) {
  const [data, setData] = useState<UnmatchedIndustries | null>(null);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  useLoad(token, async (active) => {
    const r = await coreApi.unmatchedIndustries(token);
    if (active()) setData(r.success && r.data ? r.data : { records: [], rules: [] });
  });
  const choices = activeChoices(INDUSTRY_LIST, []);
  async function join(text: string) {
    const key = picked[text];
    if (!key) return;
    setNote('');
    const r = await coreApi.joinIndustry(text, key, token);
    if (r.success && r.data) {
      setData(r.data.unmatched);
      const j = r.data.joined;
      setNote(`Joined “${text}”: ${j.leads} lead${j.leads === 1 ? '' : 's'}, ${j.accounts} customer${j.accounts === 1 ? '' : 's'} or vendor${j.accounts === 1 ? '' : 's'}, ${j.rules} rule value${j.rules === 1 ? '' : 's'}.`);
    } else setNote(r.message ?? 'Could not join it');
  }
  if (data === null) return null;
  const values = [...new Map([...data.records.map((r) => [r.value.toLowerCase(), r.value] as const), ...data.rules.map((r) => [r.value.toLowerCase(), r.value] as const)]).values()];
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div>
        <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">Industries saved as text</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          Leads, customers and vendors keep the industry people typed. These match no industry in the list yet: join each to one, and territories and assignment rules will route them. Add industries or other names on Pick lists.
        </p>
      </div>
      {note && <p className="text-[12px] text-emerald-600 dark:text-emerald-400">{note}</p>}
      {values.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">Everything matched.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-[12px]">
          {values.map((v) => {
            const rec = data.records.find((r) => r.value.toLowerCase() === v.toLowerCase());
            const rules = data.rules.filter((r) => r.value.toLowerCase() === v.toLowerCase());
            return (
              <li key={v} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span>
                  <span className="font-medium">{v}</span>{' '}
                  <span className="text-[color:var(--text-muted)]">
                    {[rec?.leads ? `${rec.leads} lead${rec.leads === 1 ? '' : 's'}` : '', rec?.accounts ? `${rec.accounts} customer or vendor record${rec.accounts === 1 ? '' : 's'}` : '', ...rules.map((r) => `${r.where}: ${r.name}`)].filter(Boolean).join(' · ')}
                  </span>
                </span>
                <span className="flex items-center gap-2">
                  <select className="h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 text-[12px]" value={picked[v] ?? ''} onChange={(e) => setPicked({ ...picked, [v]: e.target.value })} aria-label={`Industry for ${v}`}>
                    <option value="">Choose an industry…</option>
                    {choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                  <button type="button" className={btn} disabled={!picked[v]} onClick={() => void join(v)}>
                    Join
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** HSN and SAC codes (AUT-266), from the Excel file a platform administrator downloads from the GST portal. */
function HsnSacCodes({ token, isAdmin }: { token: string; isAdmin: boolean }) {
  const [status, setStatus] = useState<{ codes: number; loadedAt: string | null; fileName: string | null; version: string | null } | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await coreApi.hsnSacStatus(token);
    if (active() && r.success && r.data) setStatus(r.data);
  });
  async function upload() {
    if (!file) return;
    setBusy(true);
    setNote('');
    const r = await coreApi.loadHsnSac(token, file, version);
    setBusy(false);
    setNote(r.success && r.data ? `Read ${r.data.rows} codes (${r.data.services} service codes): ${r.data.added} added, ${r.data.updated} updated. No code is ever removed.` : r.message ?? 'Could not read the file');
    reload();
  }
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div>
        <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">HSN and SAC codes (India)</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          Search and warnings for the HSN / SAC code on tax rules and invoice lines, for companies in India. Download the HSN/SAC Excel file from the GST portal’s Search HSN Code page and load it here. Tax rates are never taken from a code.
        </p>
      </div>
      <p className="text-[12px] text-[color:var(--text-muted)]">
        {status?.codes ? `${status.codes} codes loaded${status.loadedAt ? ` on ${fmtDate(status.loadedAt)}` : ''}${status.fileName ? ` from ${status.fileName}` : ''}.` : 'No codes loaded yet, so no code is checked.'}
      </p>
      {isAdmin ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">File (.xlsx or .csv)</span>
            <input type="file" accept=".xlsx,.csv" className="text-[12px]" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">Version or download date</span>
            <input className={`${btn} w-40`} value={version} onChange={(e) => setVersion(e.target.value)} />
          </label>
          <button type="button" className={btnMain} disabled={!file || busy} onClick={() => void upload()}>
            {busy ? 'Loading…' : 'Load codes'}
          </button>
        </div>
      ) : (
        <p className="text-[11px] text-[color:var(--text-muted)]">Only a platform administrator can load the codes.</p>
      )}
      {note && <p className="text-[12px] text-[color:var(--text-muted)]">{note}</p>}
    </div>
  );
}

/** Indian bank branches (AUT-270): the shipped IFSC list, and the release file with branch details. */
function IfscBranches({ token, isAdmin }: { token: string; isAdmin: boolean }) {
  const [status, setStatus] = useState<IfscStatus | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await coreApi.ifscStatus(token);
    if (active() && r.success && r.data) setStatus(r.data);
  });
  async function upload() {
    if (!file) return;
    setBusy(true);
    setNote('');
    const r = await coreApi.loadIfsc(token, file, version);
    setBusy(false);
    setNote(r.success && r.data ? `Read ${r.data.rows} branches. ${r.data.retired} codes no longer in the file were marked retired.` : r.message ?? 'Could not read the file');
    reload();
  }
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div>
        <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">Indian bank branches (IFSC)</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          Checks the IFSC on employee bank details and before salary payment files, and fills the bank and branch. Lookups use this server's lists only. For branch names and cities, download IFSC.csv from the latest release of github.com/razorpay/ifsc and load it here.
        </p>
      </div>
      <p className="text-[12px] text-[color:var(--text-muted)]">
        {status ? `${status.shipped.codes.toLocaleString()} codes shipped (${status.shipped.version}${status.shipped.published ? `, ${fmtDate(status.shipped.published)}` : ''}). ` : ''}
        {status?.branches ? `${status.branches.toLocaleString()} branches loaded${status.loadedAt ? ` on ${fmtDate(status.loadedAt)}` : ''}${status.fileName ? ` from ${status.fileName}` : ''}.` : 'No branch file loaded, so only the bank is filled.'}
      </p>
      {status?.reminder && <p className="text-[12px] text-amber-600">{status.reminder}</p>}
      {isAdmin ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">File (IFSC.csv)</span>
            <input type="file" accept=".csv" className="text-[12px]" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">Release version</span>
            <input className={`${btn} w-40`} value={version} onChange={(e) => setVersion(e.target.value)} />
          </label>
          <button type="button" className={btnMain} disabled={!file || busy} onClick={() => void upload()}>
            {busy ? 'Loading…' : 'Load branches'}
          </button>
        </div>
      ) : (
        <p className="text-[11px] text-[color:var(--text-muted)]">Only a platform administrator can load the branch file.</p>
      )}
      {note && <p className="text-[12px] text-[color:var(--text-muted)]">{note}</p>}
    </div>
  );
}

/** ESCO or O*NET skills (AUT-264), added from the file a platform administrator downloads. */
function SkillFiles({ token, isAdmin }: { token: string; isAdmin: boolean }) {
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  async function upload() {
    if (!file) return;
    setBusy(true);
    setNote('');
    const r = await coreApi.loadSkillFile(token, file, version);
    setBusy(false);
    setNote(r.success && r.data ? `Read ${r.data.rows} skills from ${r.data.source === 'esco' ? 'ESCO' : 'O*NET'}: ${r.data.added} added, ${r.data.joined} gave other names to skills already in the list.` : r.message ?? 'Could not read the file');
  }
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div>
        <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">More skills from ESCO or O*NET</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          The Skills list above is a starter set. To add more, download the ESCO digital skills collection (CSV, English) or the O*NET Technology Skills file and load it here. Skills already in the list keep their names and gain the file's other names. The source is credited on Data sources.
        </p>
      </div>
      {isAdmin ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">File (.csv or .txt)</span>
            <input type="file" accept=".csv,.txt,.tsv" className="text-[12px]" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">Version (e.g. ESCO 1.2 or O*NET 29.1)</span>
            <input className={`${btn} w-40`} value={version} onChange={(e) => setVersion(e.target.value)} />
          </label>
          <button type="button" className={btnMain} disabled={!file || busy} onClick={() => void upload()}>
            {busy ? 'Loading…' : 'Add skills'}
          </button>
        </div>
      ) : (
        <p className="text-[11px] text-[color:var(--text-muted)]">Only a platform administrator can add skills from a file.</p>
      )}
      {note && <p className="text-[12px] text-[color:var(--text-muted)]">{note}</p>}
    </div>
  );
}

/**
 * Postal codes (AUT-260): loaded one country at a time from the GeoNames file a platform administrator downloads
 * and uploads here, because the files are large. Loading a country again replaces its codes.
 */
function PostalCodes({ token }: { token: string }) {
  const countries = useCountries(token);
  const [state, setState] = useState<PostalCountries | null>(null);
  const [country, setCountry] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await coreApi.postalCountries(token);
    if (active()) setState(r.success && r.data ? r.data : null);
  });
  async function upload() {
    if (!file) return;
    setBusy(true);
    setError('');
    setNote('');
    const r = await coreApi.loadPostalCodes(token, file, country || undefined);
    setBusy(false);
    if (r.success && r.data) {
      setNote(`Loaded ${r.data.codes} postal codes (${r.data.places} places) for ${r.data.country}.`);
      setFile(null);
      reload();
    } else setError(r.message ?? 'Loading failed');
  }
  if (!state) return null;
  const nameOf = (iso2: string) => countries.find((c) => c.iso2 === iso2)?.name ?? iso2;
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div>
        <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">Postal codes</h2>
        <p className="text-[12px] text-[color:var(--text-muted)]">
          A PIN or ZIP code suggests the city and state of an address, in the countries loaded here. Suggestions can be changed, and an address always saves, even with a code that isn't in the list. Data from{' '}
          <a href="https://download.geonames.org/export/zip/" target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
            GeoNames
          </a>
          , one country at a time.
        </p>
      </div>
      {state.countries.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">No country loaded yet.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-[12px]">
          {state.countries.map((c) => (
            <li key={c.country} className="py-1.5">
              <span className="font-medium">{nameOf(c.country)}</span>{' '}
              <span className="text-[color:var(--text-muted)]">
                {c.codes ?? '?'} codes, {c.places} places, loaded {fmtDate(c.loadedAt)}
                {c.licenceNotice ? `. ${c.licenceNotice}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {state.canLoad ? (
        <div className="flex flex-wrap items-end gap-2 pt-1">
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">Country</span>
            <select className={`${btn} min-w-40`} value={country} onChange={(e) => setCountry(e.target.value)}>
              <option value="">The one in the file</option>
              {countries.map((c) => (
                <option key={c.iso2} value={c.iso2}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-[12px]">
            <span className="block text-[color:var(--text-muted)]">GeoNames file (for example IN.zip)</span>
            <input type="file" accept=".zip,.txt" className="text-[12px]" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
          <button type="button" className={btnMain} disabled={!file || busy} onClick={() => void upload()}>
            {busy ? 'Loading…' : 'Load country'}
          </button>
        </div>
      ) : (
        <p className="text-[11px] text-[color:var(--text-muted)]">Only a platform administrator can load postal codes.</p>
      )}
      {note && <p className="text-[12px] text-emerald-600 dark:text-emerald-400">{note}</p>}
      {error && <p role="alert" className="text-[12px] text-rose-500">{error}</p>}
    </div>
  );
}

const PHONE_KINDS: Array<[keyof UnconvertedPhones, string, string]> = [
  ['lead', 'lead', 'leads'],
  ['contact', 'contact', 'contacts'],
  ['employee', 'employee', 'employees'],
  ['candidate', 'candidate', 'candidates'],
];

/** Phone numbers saved without a country code or that could not be read (AUT-261), for someone to correct. */
function UnconvertedPhoneNumbers({ token }: { token: string }) {
  const [counts, setCounts] = useState<UnconvertedPhones | null>(null);
  const [note, setNote] = useState('');
  const { reload } = useLoad(token, async (active) => {
    const r = await coreApi.unconvertedPhones(token);
    if (active()) setCounts(r.success && r.data ? r.data : null);
  });
  async function convertAgain() {
    setNote('');
    const r = await coreApi.convertPhones(token);
    if (r.success && r.data) {
      setCounts(r.data.unconverted);
      const done = Object.values(r.data.converted).reduce((n, x) => n + x.converted, 0);
      setNote(`Saved ${done} number${done === 1 ? '' : 's'} in international form.`);
    } else reload();
  }
  if (!counts) return null;
  const left = PHONE_KINDS.filter(([k]) => counts[k] > 0);
  return (
    <div className={`${card} p-4 space-y-2`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-[13px] font-semibold text-[color:var(--text-primary)]">Phone numbers without a country code</h2>
          <p className="text-[12px] text-[color:var(--text-muted)]">
            Records keep the number people typed and save its international form beside it, for WhatsApp and duplicate checks. These numbers have no country code and their record has no country, or they could not be read. Set the company country, or add the code on the record.
          </p>
        </div>
        <button type="button" className={btn} onClick={() => void convertAgain()}>
          Convert again
        </button>
      </div>
      {note && <p className="text-[12px] text-emerald-600 dark:text-emerald-400">{note}</p>}
      {left.length === 0 ? (
        <p className="text-[12px] text-[color:var(--text-muted)]">Every number has its international form.</p>
      ) : (
        <p className="text-[12px]">{left.map(([k, one, many]) => `${counts[k]} ${counts[k] === 1 ? one : many}`).join(' · ')}</p>
      )}
    </div>
  );
}

/** Core → Standard lists (AUT-256): what each shipped list is, what is loaded, and loading or updating it. */
export default function CoreStandardLists() {
  const { token, user } = useAuth();
  const [sets, setSets] = useState<ReferenceDataSet[]>([]);
  const [error, setError] = useState('');
  const { loading, reload } = useLoad(token ?? null, async (active) => {
    if (!token) return;
    const r = await coreApi.listReferenceData(token);
    if (!active()) return;
    if (r.success && Array.isArray(r.data)) setSets(r.data);
    else setError(r.message ?? 'Could not load the standard lists');
  });
  const canFixPlaces = canAny(user, 'taskflow.core.company.update', 'taskflow.crm.settings.manage');
  return (
    <div className="p-4 sm:p-6 w-full space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-[color:var(--text-primary)]">Standard lists</h1>
          <p className="text-[12px] text-[color:var(--text-muted)] mt-0.5">
            Countries, currencies and regions come from public data sets shipped with the product, so nobody types them by hand. Nothing is fetched from the internet while people work.
          </p>
        </div>
        <Link to="/core/data-sources" className="text-[12px] text-[color:var(--accent)] hover:underline">
          Data sources and credits
        </Link>
      </div>
      {error && <p role="alert" className="text-[12px] text-rose-500">{error}</p>}
      <div className={`${card} divide-y divide-[color:var(--border-subtle)]`}>
        {loading && sets.length === 0 && <p className="p-4 text-[12px] text-[color:var(--text-muted)]">Loading…</p>}
        {token && sets.map((s) => <DataSetRow key={s.id} set={s} token={token} onDone={reload} />)}
      </div>
      {token && <PublicHolidaysList token={token} isAdmin={user?.role === 'admin'} />}
      {token && <PostalCodes token={token} />}
      {token && <SkillFiles token={token} isAdmin={user?.role === 'admin'} />}
      {token && <HsnSacCodes token={token} isAdmin={user?.role === 'admin'} />}
      {token && <IfscBranches token={token} isAdmin={user?.role === 'admin'} />}
      {token && canFixPlaces && <UnmatchedPlaces token={token} />}
      {token && canFixPlaces && <UnconvertedPhoneNumbers token={token} />}
      {token && canAny(user, 'taskflow.crm.settings.manage') && <UnmatchedIndustryText token={token} />}
    </div>
  );
}
