/** Filtering, adding up and trimming a list the API returned, so counts and totals are worked out by code and not by the AI. */

export type Op = 'eq' | 'ne' | 'in' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists';
export type Where = { field: string; op: Op; value?: unknown };
export type RowsQuery = { rowsAt?: string; where?: Where[]; fields?: string[]; sum?: string[]; groupBy?: string; sortBy?: string; descending?: boolean; limit?: number };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Value at a dotted path; a list on the way gives the values of all its items. */
export function at(v: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((cur, key) => {
    if (Array.isArray(cur)) return /^\d+$/.test(key) ? cur[Number(key)] : cur.flatMap((x) => { const y = at(x, key); return y === undefined ? [] : Array.isArray(y) ? y : [y]; });
    return isObj(cur) ? cur[key] : undefined;
  }, v);
}

function compare(a: unknown, b: unknown): number | null {
  if (a == null || b == null) return null;
  // A day compares with the day part of a timestamp, so "up to the 31st" includes the 31st.
  const left = typeof b === 'string' && DAY.test(b) && typeof a === 'string' ? a.slice(0, 10) : a;
  const [x, y] = [Number(left), Number(b)];
  if (left !== '' && b !== '' && !Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  return String(left).toLowerCase().localeCompare(String(b).toLowerCase());
}

export function matches(value: unknown, { op, value: wanted }: Where): boolean {
  if (op === 'exists') return (value != null && value !== '' && !(Array.isArray(value) && !value.length)) === (wanted !== false);
  if (op === 'ne') return !matches(value, { field: '', op: 'eq', value: wanted });
  if (Array.isArray(value)) return value.some((v) => matches(v, { field: '', op, value: wanted }));
  // A linked record given by its id.
  const v = isObj(value) && value._id != null ? value._id : value;
  if (op === 'in') return (Array.isArray(wanted) ? wanted : [wanted]).some((w) => compare(v, w) === 0);
  if (op === 'contains') return v != null && String(v).toLowerCase().includes(String(wanted ?? '').toLowerCase());
  if (op === 'eq' && wanted === null) return v == null;
  const c = compare(v, wanted);
  if (c === null) return false;
  return op === 'eq' ? c === 0 : op === 'gt' ? c > 0 : op === 'gte' ? c >= 0 : op === 'lt' ? c < 0 : c <= 0;
}

/** Where the rows of an answer are: the answer itself, its `data`, or its only list of records. */
export function findRows(data: unknown, rowsAt?: string): unknown[] | null {
  if (rowsAt) {
    const v = at(data, rowsAt);
    if (!Array.isArray(v)) throw new Error(`There is no list at "${rowsAt}". ${isObj(data) ? `The answer has: ${Object.keys(data).join(', ')}` : ''}`);
    return v;
  }
  if (Array.isArray(data)) return data;
  if (!isObj(data)) return null;
  if (Array.isArray(data.data)) return data.data;
  const lists = Object.values(data).filter((v): v is unknown[] => Array.isArray(v) && v.some(isObj));
  return lists.length === 1 ? lists[0] : null;
}

const round = (n: number) => Math.round(n * 100) / 100;
const pick = (row: unknown, fields?: string[]) => (fields?.length ? Object.fromEntries(fields.map((f) => [f, at(row, f) ?? null])) : row);
const totals = (rows: unknown[], fields: string[]) => Object.fromEntries(fields.map((f) => [f, round(rows.reduce<number>((s, r) => s + (Number(at(r, f)) || 0), 0))]));

export function queryRows(all: unknown[], q: RowsQuery) {
  let rows = all.filter((r) => (q.where ?? []).every((w) => matches(at(r, w.field), w)));
  if (q.sortBy) {
    const field = q.sortBy;
    rows = [...rows].sort((a, b) => {
      const [x, y] = [at(a, field), at(b, field)];
      if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1; // empty last, either way
      return (compare(x, y) ?? 0) * (q.descending ? -1 : 1);
    });
  }
  const groups = new Map<string, unknown[]>();
  if (q.groupBy) {
    for (const r of rows) {
      const v = at(r, q.groupBy);
      const key = isObj(v) ? String(v.name ?? v.title ?? v._id) : String(v ?? '(none)');
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
  }
  return {
    matched: rows.length,
    outOf: all.length,
    ...(q.sum?.length ? { sum: totals(rows, q.sum) } : {}),
    ...(q.groupBy ? { groups: [...groups].map(([value, list]) => ({ value, count: list.length, ...(q.sum?.length ? { sum: totals(list, q.sum) } : {}) })) } : {}),
    rows: rows.slice(0, q.limit ?? 50).map((r) => pick(r, q.fields)),
  };
}
