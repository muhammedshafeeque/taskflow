import { useCallback, useState } from 'react';
import { api, rolesApi, type Role } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

/**
 * AUT-177: this workspace's own single sign-on (any OpenID Connect provider such as Okta, OneLogin, Entra ID or
 * Google Workspace): allowed domains and directories, group → role mapping, SSO only with break-glass people, and a
 * SCIM token for provisioning.
 */
type Connection = {
  _id: string;
  slug: string;
  name: string;
  enabled: boolean;
  protocol?: 'oidc' | 'saml';
  issuer?: string;
  clientId?: string;
  /** SAML (AUT-324): what the provider is set up with. */
  spEntityId?: string;
  acsUrl?: string;
  samlEntryPoint?: string | null;
  hasClientSecret: boolean;
  redirectUri: string;
  allowedDomains: string[];
  allowedTenants: string[];
  ssoOnly: boolean;
  breakGlassUserIds: string[];
  autoCreate: boolean;
  groupsClaim: string;
  groupRoles: Array<{ group: string; roleId: string }>;
  defaultRoleId?: string | null;
  scimEnabled: boolean;
  scimTokenHint?: string | null;
};
type Person = { _id: string; name: string; email: string };

const empty = {
  protocol: 'oidc' as 'oidc' | 'saml',
  slug: '',
  name: '',
  issuer: '',
  clientId: '',
  clientSecret: '',
  samlMetadata: '',
  samlEntryPoint: '',
  samlCertificate: '',
  allowedDomains: '',
  allowedTenants: '',
  groupsClaim: 'groups',
  autoCreate: true,
  enabled: false,
};
const OIDC_ONLY = ['issuer', 'clientId', 'clientSecret', 'allowedTenants'];
const SAML_ONLY = ['samlMetadata', 'samlEntryPoint', 'samlCertificate'];
const inputCls = 'w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm';
const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

export default function WorkspaceSso({ token, canManage, people }: { token: string; canManage: boolean; people: Person[] }) {
  const [rows, setRows] = useState<Connection[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [form, setForm] = useState<typeof empty | null>(null);
  const [editing, setEditing] = useState<Connection | null>(null);
  const [scim, setScim] = useState<{ token: string; baseUrl: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api.get<Connection[]>('/core/sso/connections', token);
    if (r.success) setRows(r.data ?? []);
  }, [token]);
  useLoad(canManage ? `sso|${token}` : null, () =>
    Promise.all([load(), rolesApi.list(token).then((r) => r.success && setRoles(r.data ?? []))])
  );

  async function save(body: Record<string, unknown>, id?: string) {
    setBusy(true);
    setError('');
    const r = id ? await api.patch<Connection>(`/core/sso/connections/${id}`, body, token) : await api.post<Connection>('/core/sso/connections', body, token);
    setBusy(false);
    if (!r.success) return setError(r.message ?? 'Could not save'), false;
    await load();
    return true;
  }
  async function create() {
    if (!form) return;
    const drop = form.protocol === 'saml' ? OIDC_ONLY : SAML_ONLY;
    const body = Object.fromEntries(Object.entries(form).filter(([k, v]) => !drop.includes(k) && v !== ''));
    const ok = await save({ ...body, allowedDomains: list(form.allowedDomains), ...(form.protocol === 'oidc' ? { allowedTenants: list(form.allowedTenants) } : {}) });
    if (ok) setForm(null);
  }
  async function rotate(c: Connection) {
    if (!confirm(c.scimEnabled ? 'Make a new SCIM token? The current one stops working.' : 'Turn on SCIM provisioning for this connection?')) return;
    const r = await api.post<{ token: string; baseUrl: string }>(`/core/sso/connections/${c._id}/scim-token`, {}, token);
    if (!r.success || !r.data) return setError(r.message ?? 'Could not make a token');
    setScim(r.data);
    await load();
  }
  async function remove(c: Connection) {
    if (!confirm(`Delete the ${c.name} connection? People signing in with it will need another way in.`)) return;
    const r = await api.delete(`/core/sso/connections/${c._id}`, token);
    if (!r.success) return setError(r.message ?? 'Could not delete');
    await load();
  }

  if (!canManage) return null;
  return (
    <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3 max-w-3xl">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold">Single sign-on for this workspace</h3>
          <p className="text-xs text-[color:var(--text-muted)]">Connect Okta, OneLogin, Entra ID, Google Workspace or any OpenID Connect provider.</p>
        </div>
        {!form && <button className="btn-primary btn-primary-sm rounded-lg px-3 py-1.5 text-sm" onClick={() => setForm({ ...empty })}>Add provider</button>}
      </div>
      {error && <p role="alert" className="text-sm text-rose-500">{error}</p>}
      {scim && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm space-y-1">
          <p className="font-medium">Copy this SCIM token now. It won't be shown again.</p>
          <p>Base URL: <code className="break-all">{scim.baseUrl}</code></p>
          <p>Token: <code className="break-all">{scim.token}</code></p>
          <button className="text-xs text-[color:var(--accent)]" onClick={() => setScim(null)}>Done</button>
        </div>
      )}
      {rows.map((c) => (
        <div key={c._id} className="rounded-xl border border-[color:var(--border-subtle)] p-3 text-sm space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{c.name} <span className="text-xs text-[color:var(--text-muted)]">/{c.slug}</span></span>
            <span className="flex gap-3 text-xs">
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={c.enabled} disabled={busy} onChange={(e) => void save({ enabled: e.target.checked }, c._id)} /> On
              </label>
              <button className="text-[color:var(--accent)]" onClick={() => setEditing(c)}>Edit</button>
              <button className="text-[color:var(--accent)]" onClick={() => rotate(c)}>{c.scimEnabled ? 'New SCIM token' : 'Turn on SCIM'}</button>
              <button className="text-rose-500" onClick={() => remove(c)}>Delete</button>
            </span>
          </div>
          {c.protocol === 'saml' ? (
            <p className="text-xs text-[color:var(--text-muted)] break-all">
              SAML · Entity id and metadata for your provider: {c.spEntityId} · Reply (ACS) URL: {c.acsUrl}
            </p>
          ) : (
            <p className="text-xs text-[color:var(--text-muted)] break-all">Redirect URI for your provider: {c.redirectUri}</p>
          )}
          <p className="text-xs text-[color:var(--text-muted)]">
            {c.allowedDomains.length ? `Domains: ${c.allowedDomains.join(', ')}` : 'Any domain'} · {c.ssoOnly ? 'SSO only (break-glass people can still use passwords)' : 'Passwords also allowed'}
            {c.groupRoles.length ? ` · ${c.groupRoles.length} group mappings` : ''}
          </p>
        </div>
      ))}
      {form && (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-3 grid gap-2 sm:grid-cols-2 text-sm">
          <label className="space-y-1 sm:col-span-2">
            <span className="text-xs">Protocol</span>
            <select aria-label="Protocol" className={inputCls} value={form.protocol} onChange={(e) => setForm({ ...form, protocol: e.target.value as 'oidc' | 'saml' })}>
              <option value="oidc">OpenID Connect (Okta, Entra ID, Google, Auth0, Keycloak…)</option>
              <option value="saml">SAML 2.0 (ADFS and providers without OpenID Connect)</option>
            </select>
          </label>
          {form.protocol === 'saml' && (
            <label className="space-y-1 sm:col-span-2">
              <span className="text-xs">Provider metadata XML (fills the sign-in address and certificate)</span>
              <textarea aria-label="Provider metadata XML" className={`${inputCls} h-24 font-mono text-xs`} value={form.samlMetadata} onChange={(e) => setForm({ ...form, samlMetadata: e.target.value })} />
            </label>
          )}
          {(form.protocol === 'saml'
            ? ([
                ['name', 'Name', 'ADFS'],
                ['slug', 'Sign-in name', 'acme'],
                ['samlEntryPoint', 'SAML sign-in address (or from metadata)', 'https://adfs.acme.com/adfs/ls'],
                ['samlCertificate', 'Signing certificate (or from metadata)', '-----BEGIN CERTIFICATE-----'],
                ['allowedDomains', 'Allowed email domains', 'acme.com'],
                ['groupsClaim', 'Groups attribute', 'groups'],
              ] as const)
            : ([
                ['name', 'Name', 'Okta'],
                ['slug', 'Sign-in name', 'acme'],
                ['issuer', 'Issuer', 'https://acme.okta.com'],
                ['clientId', 'Client id', ''],
                ['clientSecret', 'Client secret', ''],
                ['allowedDomains', 'Allowed email domains', 'acme.com'],
                ['allowedTenants', 'Allowed Entra directory ids (optional)', ''],
                ['groupsClaim', 'Groups claim', 'groups'],
              ] as const)
          ).map(([k, label, ph]) => (
            <label key={k} className="space-y-1">
              <span className="text-xs">{label}</span>
              <input className={inputCls} type={k === 'clientSecret' ? 'password' : 'text'} placeholder={ph} value={String(form[k])} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            </label>
          ))}
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.autoCreate} onChange={(e) => setForm({ ...form, autoCreate: e.target.checked })} /> Create accounts on first sign-in</label>
          <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Turn on now</label>
          <div className="sm:col-span-2 flex gap-2">
            <button disabled={busy} className="btn-primary btn-primary-sm rounded-lg px-3 py-1.5 text-sm" onClick={create}>Save provider</button>
            <button className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-sm" onClick={() => setForm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {editing && <EditConnection c={editing} roles={roles} people={people} busy={busy} onSave={async (b) => (await save(b, editing._id)) && setEditing(null)} onClose={() => setEditing(null)} />}
    </div>
  );
}

function EditConnection({ c, roles, people, busy, onSave, onClose }: { c: Connection; roles: Role[]; people: Person[]; busy: boolean; onSave: (b: Record<string, unknown>) => void; onClose: () => void }) {
  const [domains, setDomains] = useState(c.allowedDomains.join(', '));
  const [tenants, setTenants] = useState(c.allowedTenants.join(', '));
  const [secret, setSecret] = useState('');
  const [ssoOnly, setSsoOnly] = useState(c.ssoOnly);
  const [breakGlass, setBreakGlass] = useState<string[]>(c.breakGlassUserIds.map(String));
  const [mapping, setMapping] = useState(c.groupRoles.map((g) => ({ group: g.group, roleId: String(g.roleId) })));
  const [defaultRole, setDefaultRole] = useState(c.defaultRoleId ? String(c.defaultRoleId) : '');
  return (
    <div className="rounded-xl border border-[color:var(--accent)]/40 p-3 space-y-2 text-sm">
      <div className="font-medium">Edit {c.name}</div>
      <label className="block space-y-1"><span className="text-xs">Allowed email domains</span><input className={inputCls} value={domains} onChange={(e) => setDomains(e.target.value)} /></label>
      <label className="block space-y-1"><span className="text-xs">Allowed Entra directory ids</span><input className={inputCls} value={tenants} onChange={(e) => setTenants(e.target.value)} /></label>
      <label className="block space-y-1"><span className="text-xs">New client secret (leave empty to keep)</span><input className={inputCls} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} /></label>
      <div className="space-y-1">
        <span className="text-xs">Provider group → role (first match wins)</span>
        {mapping.map((m, i) => (
          <div key={i} className="flex gap-2">
            <input className={inputCls} placeholder="Group" value={m.group} onChange={(e) => setMapping(mapping.map((x, j) => (j === i ? { ...x, group: e.target.value } : x)))} />
            <select className={inputCls} value={m.roleId} onChange={(e) => setMapping(mapping.map((x, j) => (j === i ? { ...x, roleId: e.target.value } : x)))}>
              <option value="">Role…</option>
              {roles.map((r) => <option key={r._id} value={r._id}>{r.name}</option>)}
            </select>
            <button className="text-rose-500 text-xs" onClick={() => setMapping(mapping.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <button className="text-xs text-[color:var(--accent)]" onClick={() => setMapping([...mapping, { group: '', roleId: '' }])}>Add mapping</button>
      </div>
      <label className="block space-y-1">
        <span className="text-xs">Role for new people with no mapped group</span>
        <select className={inputCls} value={defaultRole} onChange={(e) => setDefaultRole(e.target.value)}>
          <option value="">Workspace default</option>
          {roles.map((r) => <option key={r._id} value={r._id}>{r.name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={ssoOnly} onChange={(e) => setSsoOnly(e.target.checked)} /> SSO only: staff can't sign in with a password</label>
      {ssoOnly && (
        <div className="space-y-1">
          <span className="text-xs">Break-glass people who can still use their password if the provider is down</span>
          <div className="max-h-32 overflow-y-auto rounded border border-[color:var(--border-subtle)] p-2">
            {people.map((p) => (
              <label key={p._id} className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={breakGlass.includes(p._id)} onChange={(e) => setBreakGlass(e.target.checked ? [...breakGlass, p._id] : breakGlass.filter((x) => x !== p._id))} />
                {p.name} <span className="text-[color:var(--text-muted)]">{p.email}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      <div className="flex gap-2">
        <button
          disabled={busy}
          className="btn-primary btn-primary-sm rounded-lg px-3 py-1.5 text-sm"
          onClick={() =>
            onSave({
              allowedDomains: list(domains),
              allowedTenants: list(tenants),
              ...(secret ? { clientSecret: secret } : {}),
              ssoOnly,
              breakGlassUserIds: breakGlass,
              groupRoles: mapping.filter((m) => m.group && m.roleId),
              defaultRoleId: defaultRole || null,
            })
          }
        >
          Save
        </button>
        <button className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-sm" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}
