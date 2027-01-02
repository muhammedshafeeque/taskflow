import { uploadLinksMiddleware } from './modules/uploads/uploadLinks.middleware';
import express from 'express';
import passport from 'passport';
import cors from 'cors';
import helmet from 'helmet';
import { apiRoutes } from './routes';
import { wellKnownRouter } from './modules/mcp/mcpOAuth';
import { mcpJson } from './modules/mcp/mcpBodyLimit';
import { errorHandler } from './middleware/errorHandler';
import morgan from 'morgan';
import { env } from './config/env';
import { isMonitorClientEnabled, monitorHttp, monitorLog, monitorTransaction, shouldSkipMonitorHttp } from './shared/monitorClient';
import { currentTrace, endpointName, installAutoSpans, runWithTrace } from './shared/monitorTracing';

// Mongoose queries and outgoing calls become spans of the request's transaction (AUT-425).
if (isMonitorClientEnabled()) installAutoSpans(shouldSkipMonitorHttp);

const app = express();

// Behind nginx/a load balancer, set TRUST_PROXY (e.g. 1) so rate limits see the real client IP.
if (process.env.TRUST_PROXY) {
  const v = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v);
}
app.use(passport.initialize());

// Allow the frontend (different origin in dev) to load uploaded images/videos.
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // SPA embeds Atrium; API itself is not framed. Keep defaults permissive for frameAncestors on API responses.
    contentSecurityPolicy: false,
    frameguard: false,
  })
);
const allowedOrigins = env.allowedOrigins;

app.use(
  cors({
    origin: (origin, cb) => {
      // Allow same-origin / non-browser requests (curl, server-to-server).
      if (!origin) return cb(null, true);
      // Always allow configured frontends; never open CORS when unset in production.
      if (allowedOrigins.includes(origin)) return cb(null, true);
      if (allowedOrigins.length === 0 && env.nodeEnv !== 'production') {
        return cb(null, true);
      }
      return cb(new Error(`CORS blocked for origin: ${origin}`));
    },
    // Only the upload session cookie relies on this; the API itself uses bearer tokens.
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Organization-Id', 'X-Monitor-Key', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
  })
);
// A pasted transcript is longer than the usual 100 kB, above all in scripts that take 3 bytes a letter (AUT-108).
app.use('/api/ai/meetings', express.json({ limit: '500kb' }));
// MCP calls keep 500 kB, except the doc page tools, which carry a whole page as large as Docs takes (AUT-356).
app.use('/api/mcp', mcpJson);
// Asset CSV imports and discovery reports with installed software lists (AUT-210).
app.use(['/api/assets/import', '/api/assets/discovery/report'], express.json({ limit: '2mb' }));
// Punch files may be 3 MB (a month of device punches), sent as text in JSON, so escaping adds a little (AUT-229).
app.use('/api/hrms/punches/import', express.json({ limit: '4mb' }));
// Employee files hold up to 500 people, which can pass the usual 100 kB (AUT-229).
app.use('/api/hrms/employees/import', express.json({ limit: '1mb' }));
// A doc page may hold 2 million characters (docPages.service MAX_CONTENT), up to 3 bytes each once sent, plus
// JSON escaping of its HTML. Only creating and saving a page get this limit; comments and the rest keep 100 kB (AUT-236).
const docPageJson = express.json({ limit: '8mb' });
app.use('/api/docs/pages', (req, res, next) =>
  (req.method === 'POST' || req.method === 'PATCH') && /^\/[^/]*$/.test(req.path) ? docPageJson(req, res, next) : next()
);
app.use(
  express.json({
    // Payment and GitHub webhooks verify an HMAC over the exact bytes received.
    verify: (req, _res, buf) => {
      if (/^\/api\/webhooks\/(payments|github)/.test((req as { url?: string }).url ?? '')) {
        (req as unknown as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
      }
    },
  })
);
app.use((req, res, next) => {
  if (shouldSkipMonitorHttp(req.originalUrl)) return next();
  if (!isMonitorClientEnabled()) return next();
  runWithTrace(() => watchRequest(req, res, next));
});
function watchRequest(req: express.Request, res: express.Response, next: express.NextFunction) {
  const trace = currentTrace();
  const started = Date.now();
  res.on('finish', () => {
    if (res.statusCode === 304) return;
    const durationMs = Date.now() - started;
    const url = req.originalUrl;
    const noisy =
      url.includes('/api/auth/me') ||
      url.includes('/api/core/modules') ||
      url.includes('/api/notifications');
    if (noisy && res.statusCode < 400 && durationMs < 1500) return;
    monitorHttp({
      method: req.method,
      url,
      status: res.statusCode,
      durationMs,
      direction: 'in',
    });
    if (res.statusCode >= 400 || durationMs >= 800) {
      // Ids in the path become :id, so requests group by endpoint (AUT-425).
      monitorTransaction(`${req.method} ${endpointName(req.path)}`, durationMs, String(res.statusCode), trace);
    }
    if (res.statusCode >= 500) {
      monitorLog(`${req.method} ${url} → ${res.statusCode} (${durationMs}ms)`, 'error');
    }
  });
  next();
}
app.use(morgan('dev'));
// File links: signed in responses, checked and unsigned in request bodies (AUT-82).
app.use('/api', uploadLinksMiddleware);
app.use('/api', apiRoutes);
// OAuth discovery for MCP clients (they look at the site root first; also served under /api/mcp).
app.use('/.well-known', wellKnownRouter());

app.use(errorHandler);

export default app;
