import { CI_FIELD_TYPES, type CiFieldType, type ICiFieldDef } from './cmdb.models';

/** The types every workspace starts with (AUT-207). They are plain data and can be edited like any other type. */
export const STARTER_CI_TYPES: Array<{ key: string; name: string; expiryField?: string; fields: ICiFieldDef[] }> = [
  { key: 'server', name: 'Server', fields: [
    { key: 'ip', label: 'IP address', type: 'text' },
    { key: 'os', label: 'Operating system', type: 'text' },
    { key: 'cpu', label: 'CPU cores', type: 'number' },
    { key: 'ramGb', label: 'RAM (GB)', type: 'number' },
  ] },
  { key: 'vm', name: 'Virtual machine', fields: [
    { key: 'ip', label: 'IP address', type: 'text' },
    { key: 'os', label: 'Operating system', type: 'text' },
    { key: 'provider', label: 'Provider', type: 'list', options: ['vmware', 'hyper-v', 'kvm', 'aws', 'azure', 'gcp', 'other'] },
  ] },
  { key: 'application', name: 'Application', fields: [
    { key: 'url', label: 'URL', type: 'text' },
    { key: 'version', label: 'Version', type: 'text' },
  ] },
  { key: 'database', name: 'Database', fields: [
    { key: 'engine', label: 'Engine', type: 'list', options: ['postgres', 'mysql', 'mongodb', 'sqlserver', 'oracle', 'redis', 'other'] },
    { key: 'version', label: 'Version', type: 'text' },
    { key: 'credentials', label: 'Credentials (vault reference)', type: 'secret_ref' },
  ] },
  { key: 'service', name: 'Business service', fields: [
    { key: 'tier', label: 'Tier', type: 'list', options: ['critical', 'high', 'standard'] },
  ] },
  { key: 'domain', name: 'Domain', expiryField: 'expiresOn', fields: [
    { key: 'registrar', label: 'Registrar', type: 'text' },
    { key: 'expiresOn', label: 'Expires on', type: 'date', required: true },
  ] },
  { key: 'certificate', name: 'SSL certificate', expiryField: 'expiresOn', fields: [
    { key: 'commonName', label: 'Common name', type: 'text', required: true },
    { key: 'issuer', label: 'Issuer', type: 'text' },
    { key: 'expiresOn', label: 'Expires on', type: 'date', required: true },
  ] },
  { key: 'cloud_account', name: 'Cloud account', fields: [
    { key: 'provider', label: 'Provider', type: 'list', options: ['aws', 'azure', 'gcp', 'other'] },
    { key: 'accountId', label: 'Account ID', type: 'text' },
    { key: 'credentials', label: 'Credentials (vault reference)', type: 'secret_ref' },
  ] },
];

const KEY_RE = /^[a-z][a-zA-Z0-9_]{0,39}$/;

/** Turns a name into a key: "SSL certificate" → "ssl_certificate". */
export function keyFromName(name: string): string {
  const k = String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return /^[a-z]/.test(k) ? k : `t_${k}`.slice(0, 40);
}

/** Checks and cleans a type's field list. Throws a message naming the first problem. */
export function cleanFieldDefs(input: unknown): ICiFieldDef[] {
  if (!Array.isArray(input)) throw new Error('Fields must be a list');
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    const label = String(f.label ?? '').trim();
    if (!label) throw new Error(`Field ${i + 1} needs a label`);
    const key = String(f.key ?? '').trim() || keyFromName(label).replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
    if (!KEY_RE.test(key)) throw new Error(`Field key "${key}" must start with a letter and use letters, numbers or _`);
    if (seen.has(key)) throw new Error(`Field key "${key}" is used twice`);
    seen.add(key);
    const type = String(f.type ?? 'text') as CiFieldType;
    if (!CI_FIELD_TYPES.includes(type)) throw new Error(`Field "${label}" has an unknown type`);
    const def: ICiFieldDef = { key, label, type, required: Boolean(f.required) };
    if (type === 'list') {
      const options = (Array.isArray(f.options) ? f.options : String(f.options ?? '').split(','))
        .map((o) => String(o).trim())
        .filter(Boolean);
      if (!options.length) throw new Error(`List field "${label}" needs at least one choice`);
      def.options = [...new Set(options)];
    }
    return def;
  });
}

/**
 * Checks a CI's values against its type's fields and returns the cleaned values.
 * Unknown keys are dropped. Secret fields hold only a reference to where the secret lives, never the secret.
 */
export function cleanAttributes(fields: ICiFieldDef[], input: unknown): { values: Record<string, unknown>; errors: string[] } {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const f of fields) {
    const v = raw[f.key];
    const empty = v === undefined || v === null || v === '';
    if (empty) {
      if (f.required) errors.push(`${f.label} is required`);
      continue;
    }
    switch (f.type) {
      case 'number': {
        const n = Number(v);
        if (!Number.isFinite(n)) errors.push(`${f.label} must be a number`);
        else values[f.key] = n;
        break;
      }
      case 'date': {
        const d = new Date(String(v));
        if (Number.isNaN(d.getTime())) errors.push(`${f.label} must be a date`);
        else values[f.key] = d.toISOString().slice(0, 10);
        break;
      }
      case 'list': {
        const s = String(v);
        if (!(f.options ?? []).includes(s)) errors.push(`${f.label} must be one of: ${(f.options ?? []).join(', ')}`);
        else values[f.key] = s;
        break;
      }
      case 'secret_ref': {
        const s = String(v).trim();
        // A reference looks like vault://path or a short name; anything long and random-looking is probably the secret itself.
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && (s.length > 64 || /\s/.test(s))) errors.push(`${f.label} must be a reference to where the secret is kept, such as vault://path, not the secret`);
        else values[f.key] = s;
        break;
      }
      default:
        values[f.key] = String(v).slice(0, 2000);
    }
  }
  return { values, errors };
}

/** The expiry date of a CI from its type's expiry field, if any. */
export function expiryFrom(expiryField: string | undefined, values: Record<string, unknown>): Date | undefined {
  if (!expiryField) return undefined;
  const v = values[expiryField];
  if (!v) return undefined;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d;
}
