// Monitor SDK for Node apps (Express and Mongoose), with no dependencies (AUT-425).
//
//   const monitor = require('./monitor-node');
//   monitor.init({ url: process.env.MONITOR_URL, key: process.env.MONITOR_KEY, release: process.env.APP_VERSION, mongoose: require('mongoose') });
//   app.use(monitor.requestHandler());        // before your routes
//   app.use(monitor.errorHandler());          // after your routes
//
// Each request becomes a transaction. Mongoose queries and outgoing fetch calls made while it runs are sent as spans,
// so Monitor shows where a slow request spends its time. Wrap other work with monitor.span('label', async () => ...).
// Only requests slower than `slowMs` (default 500) or that fail are sent. Filters are sent as key names only.
'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const storage = new AsyncLocalStorage();
const MAX_SPANS = 100;
let cfg = null;

function send(kind, body) {
  if (!cfg) return;
  fetchOrig(`${cfg.url}/api/monitor/ingest/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Monitor-Key': cfg.key },
    body: JSON.stringify({ release: cfg.release, ...body }),
  }).catch(() => {});
}

let fetchOrig = globalThis.fetch;

function record(op, description, startedAt, status) {
  const t = storage.getStore();
  if (!t) return;
  if (t.spans.length >= MAX_SPANS) return void (t.dropped += 1);
  const now = performance.now();
  t.spans.push({ op, description: String(description).slice(0, 300), startMs: Math.round(startedAt - t.started), durationMs: Math.round(now - startedAt), status });
}

function keysOf(filter) {
  return filter && typeof filter === 'object' ? `{${Object.keys(filter).slice(0, 6).join(', ')}}` : '';
}

function wrap(proto, name, describe) {
  const orig = proto[name];
  proto[name] = function (...args) {
    if (!storage.getStore()) return orig.apply(this, args);
    const start = performance.now();
    const desc = describe(this);
    return orig.apply(this, args).then(
      (r) => (record('db', desc, start), r),
      (e) => {
        record('db', desc, start, 'error');
        throw e;
      }
    );
  };
}

function endpoint(path) {
  return path
    .split('/')
    .map((s) => (/^[0-9a-f]{24}$/i.test(s) || /^\d+$/.test(s) || /^[0-9a-f-]{36}$/i.test(s) ? ':id' : s))
    .join('/');
}

exports.init = function init(options) {
  if (cfg) return;
  if (!options || !options.url || !options.key) return;
  cfg = { url: String(options.url).replace(/\/+$/, ''), key: options.key, release: options.release, slowMs: options.slowMs ?? 500 };
  const mongoose = options.mongoose;
  if (mongoose) {
    wrap(mongoose.Query.prototype, 'exec', (q) => `${q.model && q.model.collection ? q.model.collection.name : '?'}.${q.op || 'query'} ${keysOf(q.getFilter && q.getFilter())}`);
    wrap(mongoose.Aggregate.prototype, 'exec', (a) => `${a._model && a._model.collection ? a._model.collection.name : '?'}.aggregate`);
    wrap(mongoose.Model.prototype, 'save', (d) => `${d.collection ? d.collection.name : '?'}.save`);
  }
  if (typeof fetchOrig === 'function') {
    const base = fetchOrig;
    globalThis.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : input && input.href ? input.href : input && input.url;
      if (!storage.getStore() || String(url).includes('/monitor/ingest/')) return base(input, init);
      const start = performance.now();
      let label = String(url);
      try {
        const u = new URL(url);
        label = `${u.host}${u.pathname}`;
      } catch {}
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      try {
        const res = await base(input, init);
        record('http', `${method} ${label}`, start, String(res.status));
        return res;
      } catch (e) {
        record('http', `${method} ${label}`, start, 'error');
        throw e;
      }
    };
  }
};

exports.span = async function span(description, fn) {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    record('custom', description, start);
  }
};

exports.requestHandler = function requestHandler() {
  return (req, res, next) => {
    if (!cfg) return next();
    const trace = { traceId: crypto.randomBytes(8).toString('hex'), started: performance.now(), spans: [], dropped: 0 };
    storage.run(trace, () => {
      const started = Date.now();
      res.on('finish', () => {
        const durationMs = Date.now() - started;
        if (durationMs < cfg.slowMs && res.statusCode < 500) return;
        send('transactions', {
          name: `${req.method} ${endpoint((req.originalUrl || req.url).split('?')[0])}`,
          durationMs,
          status: String(res.statusCode),
          traceId: trace.traceId,
          spans: trace.spans,
          droppedSpans: trace.dropped,
        });
      });
      next();
    });
  };
};

exports.errorHandler = function errorHandler() {
  return (err, req, res, next) => {
    if (cfg) send('errors', { message: String((err && err.message) || err), type: (err && err.name) || 'Error', stack: err && err.stack });
    next(err);
  };
};
