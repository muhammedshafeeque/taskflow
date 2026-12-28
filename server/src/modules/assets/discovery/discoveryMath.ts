/** Pure parts of CSV import and discovery (AUT-210), kept apart so they can be unit tested. */

export type DiscoveryReport = {
  hostname?: string;
  serial?: string;
  macs: string[];
  os?: string;
  cpu?: number;
  ramGb?: number;
  ips: string[];
  software: Array<{ name: string; version?: string }>;
  lastSeenAt: Date;
  name?: string;
  manufacturer?: string;
  model?: string;
};

const str = (v: unknown, max = 200) => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim().slice(0, max));

export function normaliseMac(v: string): string | null {
  const hex = String(v).toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12 || /^0+$/.test(hex)) return null;
  return hex.match(/.{2}/g)!.join(':');
}

/** Cleans what an agent sends. Throws when the report names no hostname, serial or MAC to match on. */
export function normaliseReport(raw: Record<string, unknown>, now: Date = new Date()): DiscoveryReport {
  const list = (v: unknown) => (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v]);
  const macs = [...new Set(list(raw.macs ?? raw.mac ?? raw.macAddresses).map((m) => normaliseMac(String(m))).filter(Boolean) as string[])].slice(0, 20);
  const ips = [...new Set(list(raw.ips ?? raw.ip ?? raw.ipAddresses).map((i) => String(i).trim()).filter((i) => /^[0-9a-fA-F:.]{3,45}$/.test(i)))].slice(0, 20);
  const software = list(raw.software ?? raw.installedSoftware)
    .map((s) => (typeof s === 'string' ? { name: s } : (s as Record<string, unknown>)))
    .map((s) => ({ name: str(s.name, 200) ?? '', version: str(s.version, 60) }))
    .filter((s) => s.name)
    .slice(0, 2000);
  const num = (v: unknown) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const seen = raw.lastSeen ?? raw.lastSeenAt;
  const at = seen ? new Date(String(seen)) : now;
  const r: DiscoveryReport = {
    hostname: str(raw.hostname, 253)?.toLowerCase(),
    serial: str(raw.serial ?? raw.serialNumber, 100),
    macs,
    os: str(raw.os, 200),
    cpu: num(raw.cpu ?? raw.cpuCores),
    ramGb: num(raw.ramGb ?? raw.ram),
    ips,
    software,
    // A clock far in the future on the device does not make it look fresh forever.
    lastSeenAt: Number.isNaN(at.getTime()) || at.getTime() > now.getTime() + 5 * 60 * 1000 ? now : at,
    name: str(raw.name, 200),
    manufacturer: str(raw.manufacturer, 100),
    model: str(raw.model, 100),
  };
  if (r.serial && /^(none|unknown|to be filled.*|default string|0+|n\/a)$/i.test(r.serial)) r.serial = undefined;
  if (!r.hostname && !r.serial && !r.macs.length) throw new Error('A report needs a hostname, serial number or MAC address to match on');
  return r;
}

/** The key that ties repeat reports of one device together. */
export function matchKeyOf(r: Pick<DiscoveryReport, 'serial' | 'hostname' | 'macs'>): string {
  return r.serial ? `serial:${r.serial.toLowerCase()}` : r.hostname ? `host:${r.hostname}` : `mac:${r.macs[0]}`;
}

export type Candidate = { id: string; serialNumber?: string | null; hostname?: string | null; macAddresses?: string[] | null };

/**
 * Matches on serial first, then hostname, then MAC. One asset found: update it. None: unknown.
 * Two different assets claimed by different keys, or a serial that points at an asset with another serial: conflict.
 */
export function decideMatch(r: Pick<DiscoveryReport, 'serial' | 'hostname' | 'macs'>, assets: Candidate[]): { action: 'update'; id: string; matchedOn: string } | { action: 'unknown' } | { action: 'conflict'; candidates: Array<{ id: string; matchedOn: string }> } {
  const bySerial = r.serial ? assets.filter((a) => a.serialNumber && a.serialNumber.toLowerCase() === r.serial!.toLowerCase()) : [];
  const byHost = r.hostname ? assets.filter((a) => a.hostname && a.hostname.toLowerCase() === r.hostname) : [];
  const byMac = r.macs.length ? assets.filter((a) => (a.macAddresses ?? []).some((m) => r.macs.includes(m))) : [];
  const hits = new Map<string, string[]>();
  for (const [list, on] of [[bySerial, 'serial'], [byHost, 'hostname'], [byMac, 'mac']] as const) {
    for (const a of list) hits.set(a.id, [...(hits.get(a.id) ?? []), on]);
  }
  if (hits.size === 0) return { action: 'unknown' };
  if (bySerial.length === 1) {
    // A serial match wins unless hostname or MAC clearly points at a different asset that has its own serial.
    const other = [...hits.keys()].filter((id) => id !== bySerial[0].id).map((id) => assets.find((a) => a.id === id)!);
    if (other.some((o) => o.serialNumber)) return { action: 'conflict', candidates: [...hits.entries()].map(([id, on]) => ({ id, matchedOn: on.join(', ') })) };
    return { action: 'update', id: bySerial[0].id, matchedOn: 'serial' };
  }
  if (hits.size === 1) {
    const [id, on] = [...hits.entries()][0];
    const a = assets.find((x) => x.id === id)!;
    // Same hostname but a different serial on record: a different device took the name.
    if (r.serial && a.serialNumber && a.serialNumber.toLowerCase() !== r.serial.toLowerCase()) return { action: 'conflict', candidates: [{ id, matchedOn: on.join(', ') }] };
    return { action: 'update', id, matchedOn: on[0] };
  }
  return { action: 'conflict', candidates: [...hits.entries()].map(([id, on]) => ({ id, matchedOn: on.join(', ') })) };
}

/** How many devices have a licence's software installed. */
export function installedCount(match: string | undefined, devices: Array<{ software?: Array<{ name: string }> }>): number {
  const m = String(match ?? '').trim().toLowerCase();
  if (!m) return 0;
  return devices.filter((d) => (d.software ?? []).some((s) => s.name.toLowerCase().includes(m))).length;
}

// ── CSV import ─────────────────────────────────────────────────────────────

/** Columns for an asset row; a CSV header that matches a label or key (any case, spaces ignored) maps to it. */
export const ASSET_IMPORT_FIELDS: Array<{ key: string; label: string; aliases?: string[] }> = [
  { key: 'assetTag', label: 'Asset tag', aliases: ['tag'] },
  { key: 'name', label: 'Name' },
  { key: 'category', label: 'Category' },
  { key: 'status', label: 'Status' },
  { key: 'serialNumber', label: 'Serial number', aliases: ['serial', 'sn'] },
  { key: 'manufacturer', label: 'Manufacturer', aliases: ['make', 'vendor'] },
  { key: 'deviceModel', label: 'Model' },
  { key: 'hostname', label: 'Hostname', aliases: ['host'] },
  { key: 'ipAddress', label: 'IP address', aliases: ['ip'] },
  { key: 'macAddresses', label: 'MAC address', aliases: ['mac'] },
  { key: 'environment', label: 'Environment' },
  { key: 'location', label: 'Location' },
  { key: 'purchaseDate', label: 'Purchase date' },
  { key: 'purchaseCost', label: 'Purchase cost', aliases: ['cost', 'price'] },
  { key: 'currency', label: 'Currency' },
  { key: 'warrantyExpiry', label: 'Warranty expiry', aliases: ['warranty'] },
  { key: 'amcExpiry', label: 'AMC expiry', aliases: ['amc'] },
  { key: 'assignedEmail', label: 'Assigned to (email)', aliases: ['assignedto', 'owneremail', 'email'] },
  { key: 'notes', label: 'Notes' },
];

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Maps CSV headers to field keys, from an explicit mapping first, then by label, key or alias. */
export function mapHeaders(headers: string[], fields: Array<{ key: string; label: string; aliases?: string[] }>, explicit: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    if (explicit[h] !== undefined) {
      if (explicit[h]) out[h] = explicit[h];
      continue;
    }
    const f = fields.find((x) => [x.key, x.label, ...(x.aliases ?? [])].some((n) => flat(n) === flat(h)));
    if (f) out[h] = f.key;
  }
  return out;
}

/** Today's asset categories; the import passes the workspace's own list (AUT-246). */
const DEFAULT_CATEGORIES = ['laptop', 'desktop', 'mobile', 'server', 'network', 'peripheral', 'other'].map((key) => ({ key, label: key, active: true }));
const STATUSES = ['in_stock', 'assigned', 'in_repair', 'retired'];

/** Checks one asset row; returns the cleaned values and the problems found. */
export function cleanAssetRow(
  row: Record<string, string>,
  categories: Array<{ key: string; label: string; active: boolean }> = DEFAULT_CATEGORIES
): { values: Record<string, unknown>; errors: string[] } {
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const [k, raw] of Object.entries(row)) {
    const v = String(raw ?? '').trim();
    if (!v) continue;
    switch (k) {
      case 'category': {
        // A key or a name, any case; only categories that are switched on.
        const c = v.toLowerCase();
        const on = categories.filter((o) => o.active);
        const hit = on.find((o) => o.key.toLowerCase() === c) ?? on.find((o) => o.label.toLowerCase() === c);
        if (!hit) errors.push(`Category "${v}" is not one of ${on.map((o) => o.label).join(', ')}`);
        else values.category = hit.key;
        break;
      }
      case 'status': {
        const st = v.toLowerCase().replace(/\s+/g, '_');
        if (!STATUSES.includes(st)) errors.push(`Status "${v}" is not one of ${STATUSES.join(', ')}`);
        else values.status = st;
        break;
      }
      case 'purchaseCost': {
        const n = Number(v.replace(/,/g, ''));
        if (!Number.isFinite(n) || n < 0) errors.push(`Purchase cost "${v}" is not a number`);
        else values.purchaseCost = n;
        break;
      }
      case 'purchaseDate':
      case 'warrantyExpiry':
      case 'amcExpiry': {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) errors.push(`${k} "${v}" is not a date`);
        else values[k] = d;
        break;
      }
      case 'currency':
        if (!/^[A-Za-z]{3}$/.test(v)) errors.push(`Currency "${v}" must be a three-letter code`);
        else values.currency = v.toUpperCase();
        break;
      case 'macAddresses': {
        const macs = v.split(/[\s;|]+/).map(normaliseMac);
        if (macs.some((m) => !m)) errors.push(`MAC address "${v}" is not valid`);
        else values.macAddresses = macs;
        break;
      }
      case 'hostname':
        values.hostname = v.toLowerCase();
        break;
      case 'assignedEmail':
        values.assignedEmail = v.toLowerCase();
        break;
      default:
        values[k] = v.slice(0, 2000);
    }
  }
  if (!values.name && !values.assetTag) errors.push('A row needs a name or an asset tag');
  return { values, errors };
}
