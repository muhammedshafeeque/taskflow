/**
 * Simple JQL parser for issue queries.
 * Supports: project, status, assignee, type, priority, sprint, labels, text
 * Operators: =, != (also "not"), in (...), not in (...), is [not] empty, ~ (text search)
 * Logic: AND, OR
 * Order: order by field ASC/DESC
 * Anything else after a field (<, >, !~, was, …) is a 400, never a silently different match (AUT-79).
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';

export interface JqlOrder {
  field: string;
  direction: 1 | -1;
}

export interface JqlParseResult {
  filter: Record<string, unknown>;
  order?: JqlOrder;
}

const FIELD_MAP: Record<string, string> = {
  project: 'project',
  status: 'status',
  assignee: 'assignee',
  type: 'type',
  priority: 'priority',
  sprint: 'sprint',
  labels: 'labels',
  key: 'key',
  created: 'createdAt',
  updated: 'updatedAt',
};

/** Fields that hold ids: their values must be ids (or the special words handled below), else Mongo fails the cast. */
const ID_FIELDS = new Set(['assignee', 'sprint', 'reporter', 'parent', 'milestone']);
const SUPPORTED = 'Use =, !=, IN (...), NOT IN (...), IS EMPTY, IS NOT EMPTY or ~.';

/** Stands for the signed-in user inside value lists until parseJql knows who that is. */
const ME = '__me__';
const unquote = (v: string | undefined) => (v ?? '').replace(/^["']|["']$/g, '');
const isMe = (field: string, v: string) => field === 'assignee' && /^(me|currentuser(\(\))?)$/i.test(v);
const isNoSprint = (field: string, v: string) => field === 'sprint' && /^(null|backlog|empty)?$/i.test(v);

/** A value for an id field: a valid id, or null for "no sprint". Throws a 400 for anything else. */
function idValue(field: string, v: string): string | null {
  if (isNoSprint(field, v)) return null;
  if (mongoose.Types.ObjectId.isValid(v)) return v;
  const hint = field === 'assignee' ? 'a user id or me' : field === 'sprint' ? 'a sprint id or backlog' : `a ${field} id`;
  throw new ApiError(400, `JQL: "${v}" is not a valid ${field}; use ${hint}.`);
}

function toMongoField(field: string): string {
  return FIELD_MAP[field.toLowerCase()] ?? field;
}

function parseValueList(tokens: string[], i: number): { values: string[]; end: number } {
  const values: string[] = [];
  let idx = i;
  if (tokens[idx] !== '(') return { values: [], end: idx };
  idx++;
  while (idx < tokens.length && tokens[idx] !== ')') {
    const v = tokens[idx];
    if (v === ',') {
      idx++;
      continue;
    }
    values.push(v.replace(/^["']|["']$/g, ''));
    idx++;
  }
  if (idx < tokens.length && tokens[idx] === ')') idx++;
  return { values, end: idx };
}

function tokenize(jql: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const s = jql.trim();
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
      continue;
    }
    if (s[i] === '(' || s[i] === ')' || s[i] === ',' || s[i] === '=') {
      tokens.push(s[i]);
      i++;
      continue;
    }
    // Comparison symbols stay tokens ("!=", "<=", "!~", …), so an unsupported one fails loudly instead of vanishing.
    if (/[!<>]/.test(s[i])) {
      const two = s.slice(i, i + 2);
      const op = /^(!=|<=|>=|!~)$/.test(two) ? two : s[i];
      tokens.push(op);
      i += op.length;
      continue;
    }
    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i];
      i++;
      let val = '';
      while (i < s.length && s[i] !== quote) {
        if (s[i] === '\\') {
          i++;
          if (i < s.length) val += s[i++];
        } else val += s[i++];
      }
      if (i < s.length) i++;
      tokens.push(quote + val + quote);
      continue;
    }
    // Words may start with a digit too: user and sprint ids are hex and often do.
    if (/[a-zA-Z0-9_~]/.test(s[i])) {
      let word = '';
      // Hyphens join word parts, so issue keys like APP-12 stay one token.
      while (i < s.length && (/[a-zA-Z0-9_.~]/.test(s[i]) || (s[i] === '-' && /[a-zA-Z0-9]/.test(s[i + 1] ?? '')))) {
        word += s[i++];
      }
      tokens.push(word);
      continue;
    }
    i++;
  }
  return tokens;
}

/** Reads one value; "currentUser()" keeps its brackets. */
function readValue(tokens: string[], idx: number, field: string): { value: string; end: number } {
  const tok = tokens[idx];
  if (tok === undefined || tok === ',' || tok === ')' || tok === '(' || /^(!=|=|<=|>=|<|>|!~|!)$/.test(tok)) {
    throw new ApiError(400, `JQL: "${field}" needs a value after its operator.`);
  }
  if (/^currentuser$/i.test(tok) && tokens[idx + 1] === '(' && tokens[idx + 2] === ')') return { value: 'currentUser()', end: idx + 3 };
  return { value: unquote(tok), end: idx + 1 };
}

/** field = value, or field != value when `negate`. */
function equality(field: string, mongoField: string, value: string, negate: boolean): Record<string, unknown> {
  if (isMe(field, value)) return negate ? { __assigneeNotMe: true } : { __assigneeMe: true };
  if (ID_FIELDS.has(field)) {
    const id = idValue(field, value);
    return { [mongoField]: negate ? { $ne: id } : id };
  }
  // An issue moved to another project is still found by its old key (AUT-125).
  if (field === 'key' && !negate) return { $or: [{ key: value }, { 'previousKeys.key': value }] };
  return { [mongoField]: negate ? { $ne: value } : value };
}

function list(field: string, mongoField: string, values: string[], negate: boolean): Record<string, unknown> {
  if (values.length === 0) throw new ApiError(400, `JQL: "${field} ${negate ? 'not in' : 'in'}" needs at least one value in brackets.`);
  const vals = ID_FIELDS.has(field) ? values.map((v) => (isMe(field, v) ? ME : idValue(field, v))) : values;
  return { [mongoField]: negate ? { $nin: vals } : { $in: vals } };
}

function parseCondition(tokens: string[], i: number): { filter: Record<string, unknown>; end: number } | null {
  if (i >= tokens.length) return null;
  const raw = tokens[i];
  // Brackets and commas outside a value list are not conditions.
  if (raw === '(' || raw === ')' || raw === ',') return null;
  const field = raw.toLowerCase();
  const mongoField = toMongoField(field);

  // "text foo" is a text search for foo.
  if (field === 'text' && tokens[i + 1] !== '~') {
    const { value, end } = readValue(tokens, i + 1, field);
    return { filter: textFilter(value), end };
  }

  const opTok = tokens[i + 1];
  if (opTok === undefined) throw new ApiError(400, `JQL: "${raw}" needs an operator and a value. ${SUPPORTED}`);
  const op = opTok.toLowerCase();
  const idx = i + 2;

  if (op === '=' || op === '!=') {
    const { value, end } = readValue(tokens, idx, field);
    return { filter: equality(field, mongoField, value, op === '!='), end };
  }

  if (op === 'in' && tokens[idx] === '(') {
    const { values, end } = parseValueList(tokens, idx);
    return { filter: list(field, mongoField, values, false), end };
  }

  if (op === 'not') {
    if (tokens[idx]?.toLowerCase() === 'in' && tokens[idx + 1] === '(') {
      const { values, end } = parseValueList(tokens, idx + 1);
      return { filter: list(field, mongoField, values, true), end };
    }
    // "field not value" reads as !=.
    const { value, end } = readValue(tokens, idx, field);
    return { filter: equality(field, mongoField, value, true), end };
  }

  if (op === 'is') {
    const negate = tokens[idx]?.toLowerCase() === 'not';
    const word = tokens[negate ? idx + 1 : idx]?.toLowerCase();
    if (word !== 'empty' && word !== 'null') throw new ApiError(400, `JQL: use "${field} is empty" or "${field} is not empty".`);
    const emptyValues = field === 'labels' ? [null, []] : ID_FIELDS.has(field) ? [null] : [null, ''];
    const filter = { [mongoField]: negate ? { $nin: emptyValues } : { $in: emptyValues } };
    return { filter, end: (negate ? idx + 2 : idx + 1) };
  }

  if (op === '~') {
    const { value, end } = readValue(tokens, idx, field);
    return { filter: textFilter(value), end };
  }

  throw new ApiError(400, `JQL: unsupported operator "${opTok}" after "${raw}". ${SUPPORTED}`);
}

function textFilter(value: string): Record<string, unknown> {
  const regex = new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return { $or: [{ title: regex }, { description: regex }, { key: regex }] };
}

function parseAndOr(tokens: string[], start: number): { filter: Record<string, unknown>; end: number; order?: JqlOrder } | null {
  const andParts: Record<string, unknown>[][] = [];
  let currentAnd: Record<string, unknown>[] = [];
  let idx = start;
  let order: JqlOrder | undefined;

  const flush = () => {
    if (currentAnd.length > 0) {
      andParts.push(currentAnd);
      currentAnd = [];
    }
  };

  while (idx < tokens.length) {
    const t = tokens[idx].toLowerCase();
    if (t === 'order' && tokens[idx + 1]?.toLowerCase() === 'by') {
      flush();
      idx += 2;
      const orderField = tokens[idx]?.toLowerCase() ?? 'created';
      const dir = tokens[idx + 1]?.toLowerCase();
      order = {
        field: toMongoField(orderField),
        direction: dir === 'asc' ? 1 : -1,
      };
      idx += 2;
      break;
    }
    if (t === 'or') {
      flush();
      idx++;
      continue;
    }
    if (t === 'and') {
      idx++;
      continue;
    }
    const cond = parseCondition(tokens, idx);
    if (cond) {
      currentAnd.push(cond.filter);
      idx = cond.end;
    } else {
      idx++;
    }
  }
  flush();

  if (andParts.length === 0) return null;

  let filter: Record<string, unknown>;
  if (andParts.length === 1 && andParts[0].length === 1) {
    filter = andParts[0][0];
  } else if (andParts.length === 1) {
    filter = { $and: andParts[0] };
  } else {
    filter = { $or: andParts.map((p) => (p.length === 1 ? p[0] : { $and: p })) };
  }

  return { filter, end: idx, order };
}

export function parseJql(jql: string, userId?: string): JqlParseResult {
  if (!jql || !jql.trim()) {
    return { filter: {} };
  }

  const tokens = tokenize(jql);
  const result = parseAndOr(tokens, 0);
  if (!result) return { filter: {} };

  // "assignee = me" anywhere in the query, also inside AND / OR.
  // Without a user, "me" is nobody: an id no user has.
  const me = userId ?? '000000000000000000000000';
  const swapMe = (node: unknown): unknown => {
    if (node === ME) return me;
    if (Array.isArray(node)) return node.map(swapMe);
    if (!node || typeof node !== 'object' || node instanceof RegExp) return node;
    const obj = node as Record<string, unknown>;
    if (obj.__assigneeMe) return { assignee: me };
    if (obj.__assigneeNotMe) return { assignee: { $ne: me } };
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, swapMe(v)]));
  };
  const filter = swapMe(result.filter) as Record<string, unknown>;

  return {
    filter,
    order: result.order,
  };
}
