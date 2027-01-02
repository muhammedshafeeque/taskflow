import { useMemo, useRef, useState, type FormEvent } from 'react';
import LegalEntities from './LegalEntities';
import RegionalFormats from './RegionalFormats';
import WorkspaceIdentity from './WorkspaceIdentity';
import WorkspaceDanger from './WorkspaceDanger';
import WorkspaceDefaultPins from './WorkspaceDefaultPins';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { coreApi, uploadFile, type CoreCompanySettings, type CoreCurrency } from '../../lib/api';
import { resolveMediaUrl } from '../../hooks/useAppDisplayName';
import { ModuleLoader } from '../../components/loaders/ModuleLoader';
import { useLoad } from '../../lib/useLoad';
import HealthRulesEditor from '../../components/settings/HealthRulesEditor';
import TimeZonePicker from '../../components/settings/TimeZonePicker';
import { CountryAutocomplete } from '../../components/CountryAutocomplete';
import { RegionAutocomplete } from '../../components/places';
import { findCountry, useCountries } from '../../components/placesData';
import PostalCodeField from '../../components/PostalCodeField';
import { workspaceDefaults } from '../../lib/workspaceDefaults';
import { dayMeaning } from '../../components/issue/workLogFormat';
import { checkTaxId, taxIdLabel, taxIdRule } from '@shared/taxIds';


const inputClass =
  'w-full h-9 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2.5 text-[13px] text-[color:var(--text-primary)] placeholder:text-[color:var(--text-muted)]/70 focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/30 focus:border-[color:var(--accent)] disabled:opacity-55';

function FieldLabel({ children, hint }: { children: string; hint?: string }) {
  return (
    <span className="flex items-baseline justify-between gap-2 mb-1">
      <span className="text-[11px] font-medium text-[color:var(--text-muted)]">{children}</span>
      {hint && <span className="text-[10px] text-[color:var(--text-muted)]/80">{hint}</span>}
    </span>
  );
}


export default function CoreCompany() {
  const { token, user, refreshUser, updateUser } = useAuth();
  const canUpdate = canAny(user, 'taskflow.core.company.update');
  const [form, setForm] = useState<CoreCompanySettings>({
    companyName: '',
    baseCurrencyCode: 'USD',
  });
  const [snapshot, setSnapshot] = useState<CoreCompanySettings | null>(null);
  const [currencies, setCurrencies] = useState<CoreCurrency[]>([]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [dirty, setDirty] = useState(false);
  const [logoBusy, setLogoBusy] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);

  const { loading } = useLoad(!token ? null : `${token}`, async (active) => {
    if (!token) return;
    await Promise.all([coreApi.getCompany(token), coreApi.listCurrencies(token, true)])
      .then(([companyRes, currencyRes]) => {
        if (!active()) return;
        if (companyRes.success && companyRes.data) {
          const data = companyRes.data as CoreCompanySettings;
          setForm(data);
          setSnapshot(data);
        }
        if (currencyRes.success && currencyRes.data) {
          setCurrencies(currencyRes.data as CoreCurrency[]);
        }
      });
  });

  // The country list itself (AUT-258), not the names that happen to appear on currencies.
  const countryRows = useCountries(token);
  const countryOptions = useMemo(() => countryRows.map((c) => c.name), [countryRows]);
  const countryCode = findCountry(countryRows, form.country)?.iso2 ?? '';
  const [taxIdDoubt, setTaxIdDoubt] = useState(false);
  // A quick look while typing; the server checks again on save, with the state's GST number (AUT-268).
  const taxIdHint = form.taxId?.trim() ? checkTaxId(countryCode, form.taxId).problem ?? '' : '';

  const currencyMeta = useMemo(() => {
    const code = form.baseCurrencyCode || 'USD';
    return currencies.find((c) => c.code === code) ?? { code, name: code, symbol: code };
  }, [currencies, form.baseCurrencyCode]);

  /** A state picked for another country no longer belongs: clear it when the country changes (AUT-259). */
  function changeCountry(country: string) {
    patch('country', country);
    const next = findCountry(countryRows, country)?.iso2 ?? '';
    if (form.stateCode && !form.stateCode.startsWith(`${next}-`)) {
      patch('state', '');
      patch('stateCode', undefined);
    }
  }

  function patch<K extends keyof CoreCompanySettings>(key: K, value: CoreCompanySettings[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty(true);
    setMessage(null);
  }

  function resetForm() {
    if (!snapshot) return;
    setForm(snapshot);
    setDirty(false);
    setMessage(null);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    await saveProfile(false);
  }

  /** `confirmTaxId`: "Save anyway" for a tax ID whose format looks wrong for the country (AUT-268). */
  async function saveProfile(confirmTaxId: boolean) {
    if (!token || !canUpdate) return;
    setTaxIdDoubt(false);
    if (!form.companyName.trim()) {
      setMessage({ type: 'err', text: 'Company name is required.' });
      return;
    }
    setSaving(true);
    setMessage(null);
    const res = await coreApi.updateCompany(
      {
        companyName: form.companyName.trim(),
        legalName: form.legalName?.trim() || undefined,
        logoUrl: form.logoUrl?.trim() || '',
        address: form.address?.trim() || undefined,
        city: form.city?.trim() || undefined,
        postalCode: form.postalCode?.trim() || '',
        // Codes are saved beside the text on the server (AUT-258, AUT-259); an empty state clears it.
        state: form.state?.trim() || '',
        stateCode: form.stateCode || undefined,
        country: form.country?.trim() || undefined,
        taxId: form.taxId?.trim() || undefined,
        ...(confirmTaxId ? { taxIdConfirmed: true } : {}),
        website: form.website?.trim() || undefined,
        baseCurrencyCode: form.baseCurrencyCode || 'USD',
        timezone: form.timezone?.trim() || undefined,
        notes: form.notes?.trim() || undefined,
        // Empty goes back to HR's weekly hours (AUT-244).
        hoursPerDay: form.hoursPerDay ? Number(form.hoursPerDay) : null,
        // The company brand customers see (AUT-247); empty goes back to the product's.
        brandColor: form.brandColor?.trim() || null,
        emailFooter: form.emailFooter?.trim() || null,
        supportEmail: form.supportEmail?.trim() || null,
      },
      token
    );
    setSaving(false);
    if (res.success && res.data) {
      const data = res.data as CoreCompanySettings;
      setForm(data);
      setSnapshot(data);
      setDirty(false);
      setMessage({ type: 'ok', text: 'Company profile saved.' });
      // Keep shell branding (sidebar / tab title / logo) in sync via org summary.
      if (user?.activeOrganizationId && user.organizations) {
        const nextName = data.companyName.trim();
        const nextLogo = data.logoUrl?.trim() || undefined;
        updateUser({
          ...user,
          organizations: user.organizations.map((o) =>
            o.id === user.activeOrganizationId
              ? { ...o, name: nextName, logoUrl: nextLogo }
              : o
          ),
        });
      }
      void refreshUser();
    } else {
      if ((res as { data?: { reason?: string } }).data?.reason === 'tax_id_format') setTaxIdDoubt(true);
      setMessage({ type: 'err', text: (res as { message?: string }).message ?? 'Could not save.' });
    }
  }

  async function persistLogo(logoUrl: string) {
    if (!token || !canUpdate) return;
    setLogoBusy(true);
    setMessage(null);
    const res = await coreApi.updateCompany({ logoUrl }, token);
    setLogoBusy(false);
    if (!res.success || !res.data) {
      setMessage({ type: 'err', text: (res as { message?: string }).message ?? 'Could not update logo.' });
      return;
    }
    const data = res.data as CoreCompanySettings;
    setForm((f) => ({ ...f, logoUrl: data.logoUrl }));
    setSnapshot((s) => (s ? { ...s, logoUrl: data.logoUrl } : s));
    if (user?.activeOrganizationId && user.organizations) {
      const nextLogo = data.logoUrl?.trim() || undefined;
      updateUser({
        ...user,
        organizations: user.organizations.map((o) =>
          o.id === user.activeOrganizationId ? { ...o, logoUrl: nextLogo } : o
        ),
      });
    }
    void refreshUser();
    setMessage({ type: 'ok', text: logoUrl ? 'Logo updated.' : 'Logo removed.' });
  }

  async function handleLogoFile(file: File) {
    if (!token || !canUpdate) return;
    const okTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml'];
    if (!okTypes.includes(file.type)) {
      setMessage({ type: 'err', text: 'Please upload a JPEG, PNG, GIF, WebP, or SVG image.' });
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setMessage({ type: 'err', text: 'Logo must be under 2 MB.' });
      return;
    }
    setLogoBusy(true);
    setMessage(null);
    const res = await uploadFile(file, token);
    if (!res.success || !res.data?.url) {
      setLogoBusy(false);
      setMessage({ type: 'err', text: (res as { message?: string }).message ?? 'Upload failed.' });
      return;
    }
    await persistLogo(res.data.url);
  }

  const logoPreview = resolveMediaUrl(form.logoUrl);

  if (loading) {
    return <ModuleLoader label="Loading company profile…" />;
  }

  return (
    <>
    {/* shrink-0: in the page's flex column the form keeps its full height, or it spills over the sections below and
        its sticky save bar lands on top of them (AUT-409). */}
    <form onSubmit={save} className="min-h-full shrink-0 flex flex-col">
      <div className="flex-1 p-4 sm:p-6 w-full space-y-3 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight text-[color:var(--text-primary)]">Company</h1>
            <p className="text-[12px] text-[color:var(--text-muted)] mt-0.5">
              Legal and trading identity for this workspace. Name syncs to the organization and appears as the platform name everywhere in the app.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-[color:var(--text-muted)]">
              {currencyMeta.symbol ? `${currencyMeta.symbol} ` : ''}
              {currencyMeta.code}
            </span>
            {form.timezone && (
              <span className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] px-2 py-1 text-[color:var(--text-muted)]">
                {form.timezone}
              </span>
            )}
            <Link to="/core/currencies" className="text-[color:var(--accent)] hover:underline px-1">
              Currencies
            </Link>
            <Link to="/core/exchange-rates" className="text-[color:var(--accent)] hover:underline px-1">
              Exchange rates
            </Link>
          </div>
        </div>

        <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-hidden">
          <div className="px-3 sm:px-4 py-2.5 border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-page)]/35">
            <h2 className="text-[12px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)]">
              Company profile
            </h2>
          </div>

          <div className="p-3 sm:p-4 space-y-4">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)] mb-2">
                Branding
              </p>
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[color:var(--border-subtle)] bg-white">
                  {logoPreview ? (
                    <img src={logoPreview} alt="Company logo" className="h-full w-full object-contain p-1" />
                  ) : (
                    <span className="text-[11px] text-[color:var(--text-muted)]">No logo</span>
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <p className="text-[12px] text-[color:var(--text-muted)]">
                    Shown in the work hub and module sidebar. PNG, JPEG, WebP, GIF, or SVG · max 2 MB.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <input
                      ref={logoInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/gif,image/webp,image/svg+xml"
                      className="hidden"
                      disabled={!canUpdate || logoBusy}
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (file) void handleLogoFile(file);
                      }}
                    />
                    <button
                      type="button"
                      disabled={!canUpdate || logoBusy}
                      onClick={() => logoInputRef.current?.click()}
                      className="h-8 rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 text-[12px] font-medium text-[color:var(--text-primary)] hover:bg-[color:var(--bg-elevated)] disabled:opacity-55"
                    >
                      {logoBusy ? 'Uploading…' : logoPreview ? 'Change logo' : 'Upload logo'}
                    </button>
                    {logoPreview && (
                      <button
                        type="button"
                        disabled={!canUpdate || logoBusy}
                        onClick={() => void persistLogo('')}
                        className="h-8 rounded-md px-3 text-[12px] font-medium text-[color:var(--color-danger)] hover:underline disabled:opacity-55"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)] mb-2">
                Identity
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <label className="block min-w-0">
                  <FieldLabel hint="Required · syncs to org">Company name</FieldLabel>
                  <input
                    required
                    value={form.companyName}
                    disabled={!canUpdate}
                    onChange={(e) => patch('companyName', e.target.value)}
                    className={inputClass}
                    placeholder="Trading name"
                  />
                </label>
                <label className="block min-w-0">
                  <FieldLabel hint="Optional">Legal name</FieldLabel>
                  <input
                    value={form.legalName ?? ''}
                    disabled={!canUpdate}
                    onChange={(e) => patch('legalName', e.target.value)}
                    className={inputClass}
                    placeholder="Registered legal entity"
                  />
                </label>
                <label className="block min-w-0">
                  {/* The name and example follow the country (AUT-268): GSTIN in India, TRN in the UAE. */}
                  <FieldLabel>{taxIdLabel(countryCode)}</FieldLabel>
                  <input
                    value={form.taxId ?? ''}
                    disabled={!canUpdate}
                    onChange={(e) => {
                      patch('taxId', e.target.value);
                      setTaxIdDoubt(false);
                    }}
                    className={inputClass}
                    placeholder={taxIdRule(countryCode) ? `e.g. ${taxIdRule(countryCode)!.example}` : 'Your tax registration number'}
                  />
                  {taxIdHint && <span className="mt-1 block text-[11px] text-amber-600">{taxIdHint}</span>}
                  {taxIdDoubt && canUpdate && (
                    <button type="button" className="mt-1 text-[11px] text-[color:var(--accent)] hover:underline" onClick={() => void saveProfile(true)}>
                      Save anyway
                    </button>
                  )}
                </label>
                <label className="block min-w-0">
                  <FieldLabel>Website</FieldLabel>
                  <input
                    type="text"
                    inputMode="url"
                    value={form.website ?? ''}
                    disabled={!canUpdate}
                    onChange={(e) => patch('website', e.target.value)}
                    className={inputClass}
                    placeholder="https://example.com"
                  />
                </label>
              </div>
            </div>

            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)] mb-2">
                Location
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                <label className="block min-w-0 sm:col-span-2">
                  <FieldLabel>Street address</FieldLabel>
                  <input
                    value={form.address ?? ''}
                    disabled={!canUpdate}
                    onChange={(e) => patch('address', e.target.value)}
                    className={inputClass}
                    placeholder="Building, street, area"
                  />
                </label>
                <div className="block min-w-0">
                  <FieldLabel>PIN / ZIP code</FieldLabel>
                  {/* Suggests the city and state where the country's postal codes are loaded (AUT-260). */}
                  <PostalCodeField
                    token={token}
                    country={countryCode}
                    value={form.postalCode ?? ''}
                    disabled={!canUpdate}
                    inputClass={inputClass}
                    placeholder="e.g. 679328"
                    onChange={(v) => patch('postalCode', v)}
                    onPick={(p) => {
                      patch('city', p.place);
                      if (p.region) {
                        patch('state', p.region);
                        patch('stateCode', p.regionCode ?? undefined);
                      }
                    }}
                  />
                </div>
                <label className="block min-w-0">
                  <FieldLabel>City</FieldLabel>
                  <input
                    value={form.city ?? ''}
                    disabled={!canUpdate}
                    onChange={(e) => patch('city', e.target.value)}
                    className={inputClass}
                  />
                </label>
                <div className="block min-w-0">
                  <FieldLabel>Country</FieldLabel>
                  <CountryAutocomplete
                    value={form.country ?? ''}
                    countries={countryOptions}
                    disabled={!canUpdate}
                    inputClass={inputClass}
                    placeholder="Type country…"
                    onChange={(country) => changeCountry(country)}
                    onPick={(country) => changeCountry(country)}
                  />
                </div>
                <div className="block min-w-0">
                  <FieldLabel>State / region</FieldLabel>
                  <RegionAutocomplete
                    token={token}
                    country={countryCode}
                    value={form.state ?? ''}
                    disabled={!canUpdate}
                    inputClass={inputClass}
                    placeholder="e.g. Kerala"
                    onChange={(state) => {
                      patch('state', state);
                      patch('stateCode', undefined);
                    }}
                    onPick={(r) => {
                      patch('state', r.name);
                      patch('stateCode', r.code);
                    }}
                  />
                </div>
              </div>
            </div>

            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)] mb-2">
                Finance &amp; locale
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <label className="block min-w-0">
                  <FieldLabel>Base currency</FieldLabel>
                  <select
                    value={form.baseCurrencyCode || 'USD'}
                    disabled={!canUpdate}
                    onChange={(e) => patch('baseCurrencyCode', e.target.value)}
                    className={inputClass}
                  >
                    {(currencies.length ? currencies : [{ code: 'USD', name: 'US Dollar' }]).map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code} — {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block min-w-0">
                  <FieldLabel>Timezone</FieldLabel>
                  <TimeZonePicker value={form.timezone || ''} disabled={!canUpdate} onChange={(tz) => patch('timezone', tz)} className={inputClass} />
                </label>
                <label className="block min-w-0">
                  <FieldLabel>Hours in a working day</FieldLabel>
                  <input
                    type="number"
                    min={1}
                    max={24}
                    step={0.25}
                    value={form.hoursPerDay ?? ''}
                    placeholder={String(workspaceDefaults().hoursPerDay)}
                    disabled={!canUpdate}
                    onChange={(e) => patch('hoursPerDay', e.target.value === '' ? undefined : Number(e.target.value))}
                    className={inputClass}
                  />
                  <span className="mt-1 block text-[11px] text-[color:var(--text-muted)]">
                    {dayMeaning(form.hoursPerDay || workspaceDefaults().hoursPerDay)} in work logs and estimates. Empty uses HR’s weekly hours.
                  </span>
                </label>
              </div>
            </div>

            <div className="space-y-3">
              <FieldLabel>Brand customers see</FieldLabel>
              <p className="text-[11px] text-[color:var(--text-muted)]">
                Emails to customers, candidates and vendors and the customer portal show your company name, logo and these. Left empty, they use the app’s own colour.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="block min-w-0">
                  <FieldLabel>Accent colour</FieldLabel>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={form.brandColor || '#4f46e5'}
                      disabled={!canUpdate}
                      onChange={(e) => patch('brandColor', e.target.value)}
                      className="h-9 w-12 rounded border border-[color:var(--border-subtle)] bg-transparent"
                      aria-label="Accent colour"
                    />
                    <input value={form.brandColor ?? ''} placeholder="#4f46e5" disabled={!canUpdate} onChange={(e) => patch('brandColor', e.target.value)} className={inputClass} />
                  </div>
                  <span className="mt-1 block text-[11px] text-[color:var(--text-muted)]">Buttons use white text on it, so it must be dark enough to read.</span>
                </label>
                <label className="block min-w-0">
                  <FieldLabel>Support email</FieldLabel>
                  <input type="email" value={form.supportEmail ?? ''} disabled={!canUpdate} onChange={(e) => patch('supportEmail', e.target.value)} className={inputClass} placeholder="support@yourcompany.com" />
                </label>
                <label className="block min-w-0">
                  <FieldLabel>Email footer</FieldLabel>
                  <textarea rows={2} maxLength={500} value={form.emailFooter ?? ''} disabled={!canUpdate} onChange={(e) => patch('emailFooter', e.target.value)} className={inputClass} placeholder="Company address, registration number…" />
                </label>
              </div>
            </div>

            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wide text-[color:var(--text-muted)] mb-2">
                Notes
              </p>
              <textarea
                rows={4}
                value={form.notes ?? ''}
                disabled={!canUpdate}
                onChange={(e) => patch('notes', e.target.value)}
                className={`${inputClass} h-auto min-h-[5.5rem] py-2 resize-y`}
                placeholder="Payment terms, registered office notes, invoice footnotes…"
              />
            </div>
          </div>
        </div>
      </div>

      {canUpdate && (
        <div className="sticky bottom-0 z-20 mt-auto border-t border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)]/95 backdrop-blur-md">
          <div className="w-full px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="text-[12px] min-h-[1.25rem]">
              {message ? (
                <span className={message.type === 'ok' ? 'text-emerald-500' : 'text-red-400'}>{message.text}</span>
              ) : dirty ? (
                <span className="text-[color:var(--text-muted)]">Unsaved changes</span>
              ) : (
                <span className="text-[color:var(--text-muted)]">All changes saved</span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!dirty || saving}
                onClick={resetForm}
                className="h-8 px-3 rounded-md text-[12px] border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] disabled:opacity-40"
              >
                Clear
              </button>
              <button
                type="submit"
                disabled={saving || !dirty}
                className="btn-primary h-8 px-4 rounded-md text-[12px] font-medium disabled:opacity-40"
              >
                {saving ? 'Saving…' : 'Save company'}
              </button>
            </div>
          </div>
        </div>
      )}
    </form>
    {token && (
      <div className="shrink-0 p-4 sm:p-6 space-y-4">
        <WorkspaceIdentity />
        <WorkspaceDefaultPins />
        <LegalEntities token={token} canEdit={canUpdate} />
        <RegionalFormats token={token} scope="workspace" canEdit={canUpdate} />
        <HealthRulesEditor token={token} scope="workspace" canEdit={canUpdate} />
        <WorkspaceDanger />
      </div>
    )}
    </>
  );
}
