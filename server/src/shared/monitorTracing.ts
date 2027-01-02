import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';
import mongoose from 'mongoose';

/**
 * Performance tracing for this API (AUT-425). Each request gets a trace; Mongoose queries and outgoing fetch calls
 * made while it runs are recorded as spans (start offset, duration, a short description), and the transaction sent to
 * Monitor carries them, so a slow request shows whether the time went to MongoDB, an outside API or the app code.
 * Client apps can send the same `traceId` and `spans` on their transactions (see deploy/monitor-sdk).
 */

export type SpanOp = 'db' | 'http' | 'custom';
export type Span = { op: SpanOp; description: string; startMs: number; durationMs: number; status?: string };
type Trace = { traceId: string; started: number; spans: Span[]; dropped: number };

const MAX_SPANS = 100;
const storage = new AsyncLocalStorage<Trace>();

export function currentTrace(): Trace | undefined {
  return storage.getStore();
}

/** Runs `fn` inside a new trace. */
export function runWithTrace<T>(fn: () => T, traceId = crypto.randomBytes(8).toString('hex')): T {
  return storage.run({ traceId, started: performance.now(), spans: [], dropped: 0 }, fn);
}

export function recordSpan(op: SpanOp, description: string, startedAt: number, status?: string) {
  const t = storage.getStore();
  if (!t) return;
  if (t.spans.length >= MAX_SPANS) {
    t.dropped += 1;
    return;
  }
  t.spans.push({
    op,
    description: description.slice(0, 300),
    startMs: Math.max(0, Math.round(startedAt - t.started)),
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    status,
  });
}

/** Times a block of app code as a custom span. */
export async function traceBlock<T>(description: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    recordSpan('custom', description, start);
  }
}

/** Keys of a filter, without values, so no personal data goes into a span. */
export function describeFilter(filter: unknown): string {
  if (!filter || typeof filter !== 'object') return '';
  const keys = Object.keys(filter as Record<string, unknown>).slice(0, 6);
  return keys.length ? `{${keys.join(', ')}}` : '{}';
}

/** Host and path of a URL, without its query string. */
export function describeUrl(input: unknown): string {
  try {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? ''));
    return `${u.host}${u.pathname}`;
  } catch {
    return String(input).slice(0, 120);
  }
}

/** A path with its ids replaced by :id, e.g. /api/issues/AUT-12/comments/6a1… → /api/issues/:id/comments/:id. */
export function endpointName(path: string): string {
  return path
    .split('/')
    .map((seg) => (/^[0-9a-f]{24}$/i.test(seg) || /^\d+$/.test(seg) || /^[A-Z][A-Z0-9]*-\d+$/.test(seg) || /^[0-9a-f-]{36}$/i.test(seg) ? ':id' : seg))
    .join('/');
}

let installed = false;

/** Records Mongoose queries, aggregates and saves, and outgoing fetch calls, as spans of the current trace. */
export function installAutoSpans(skipUrl: (url: string) => boolean) {
  if (installed) return;
  installed = true;

  const q = mongoose.Query.prototype as unknown as { exec: (...a: unknown[]) => Promise<unknown> };
  const origExec = q.exec;
  q.exec = function patchedExec(this: { op?: string; model?: { collection?: { name?: string } }; getFilter?: () => unknown }, ...args: unknown[]) {
    if (!storage.getStore()) return origExec.apply(this, args);
    const start = performance.now();
    const desc = `${this.model?.collection?.name ?? '?'}.${this.op ?? 'query'} ${describeFilter(this.getFilter?.())}`.trim();
    return origExec.apply(this, args).then(
      (r) => {
        recordSpan('db', desc, start);
        return r;
      },
      (err) => {
        recordSpan('db', desc, start, 'error');
        throw err;
      }
    );
  };

  const a = mongoose.Aggregate.prototype as unknown as { exec: (...a: unknown[]) => Promise<unknown> };
  const origAgg = a.exec;
  a.exec = function patchedAgg(this: { _model?: { collection?: { name?: string } } }, ...args: unknown[]) {
    if (!storage.getStore()) return origAgg.apply(this, args);
    const start = performance.now();
    const desc = `${this._model?.collection?.name ?? '?'}.aggregate`;
    return origAgg.apply(this, args).then(
      (r) => {
        recordSpan('db', desc, start);
        return r;
      },
      (err) => {
        recordSpan('db', desc, start, 'error');
        throw err;
      }
    );
  };

  const m = mongoose.Model.prototype as unknown as { save: (...a: unknown[]) => Promise<unknown> };
  const origSave = m.save;
  m.save = function patchedSave(this: { collection?: { name?: string } }, ...args: unknown[]) {
    if (!storage.getStore()) return origSave.apply(this, args);
    const start = performance.now();
    const desc = `${this.collection?.name ?? '?'}.save`;
    return origSave.apply(this, args).then(
      (r) => {
        recordSpan('db', desc, start);
        return r;
      },
      (err) => {
        recordSpan('db', desc, start, 'error');
        throw err;
      }
    );
  };

  const origFetch = globalThis.fetch;
  if (typeof origFetch === 'function') {
    globalThis.fetch = async function tracedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
      const req = input as unknown as { url?: string; method?: string };
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(req.url ?? '');
      if (!storage.getStore() || skipUrl(url)) return origFetch(input, init);
      const start = performance.now();
      const method = String(init?.method ?? (typeof input === 'object' && !(input instanceof URL) ? req.method : undefined) ?? 'GET').toUpperCase();
      try {
        const res = await origFetch(input, init);
        recordSpan('http', `${method} ${describeUrl(url)}`, start, String(res.status));
        return res;
      } catch (err) {
        recordSpan('http', `${method} ${describeUrl(url)}`, start, 'error');
        throw err;
      }
    } as typeof fetch;
  }
}

/** Time spent per span type, the slowest span, and the time not covered by spans (the app code). */
export function summarizeSpans(spans: Span[], totalMs: number) {
  const byOp: Record<string, number> = {};
  for (const s of spans) byOp[s.op] = (byOp[s.op] ?? 0) + s.durationMs;
  // Spans can overlap (parallel queries), so measure the covered time on a timeline.
  const sorted = [...spans].sort((x, y) => x.startMs - y.startMs);
  let covered = 0;
  let end = -1;
  for (const s of sorted) {
    const sEnd = s.startMs + s.durationMs;
    if (s.startMs > end) {
      covered += s.durationMs;
      end = sEnd;
    } else if (sEnd > end) {
      covered += sEnd - end;
      end = sEnd;
    }
  }
  byOp.app = Math.max(0, totalMs - covered);
  const slowest = spans.reduce<Span | undefined>((best, s) => (!best || s.durationMs > best.durationMs ? s : best), undefined);
  const top = Object.entries(byOp).sort((x, y) => y[1] - x[1])[0]?.[0];
  return { byOp, slowest, topOp: top };
}
