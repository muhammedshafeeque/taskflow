// Monitor crash reporting for React Native and Expo apps (AUT-432).
//
//   import * as monitor from 'autrium-monitor-react-native';
//   import AsyncStorage from '@react-native-async-storage/async-storage';
//   monitor.init({ url: 'https://your-server', key: 'mntr_...', release: '1.4.0', storage: AsyncStorage });
//
// Catches JS fatal errors (ErrorUtils), unhandled promise rejections (Hermes), and with the native part (a
// development or release build, not Expo Go) native crashes, Android ANRs and iOS crashes and hangs from MetricKit.
// A crash is saved on the device and sent on the next launch if the app died. Each report carries the device
// model, OS version, app version and build, and free memory. Sessions give crash-free sessions and users.
'use strict';
const { AppState, NativeModules, Platform } = require('react-native');

const Native = NativeModules && NativeModules.AutriumMonitor ? NativeModules.AutriumMonitor : null;
const QUEUE_KEY = 'autrium-monitor:queue';
const INSTALL_KEY = 'autrium-monitor:install';
const MAX_QUEUE = 30;
const MAX_CRUMBS = 30;
const NEW_SESSION_AFTER_MS = 30 * 60 * 1000;

let cfg = null;
let sessionId = null;
let userId = null;
let installId = null;
let device = {};
let appInfo = {};
let crumbs = [];
let backgroundAt = null;
let watchdog = null;
let appStateSub = null;
let memoryQueue = [];

function id() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// Storage: any object with getItem, setItem and removeItem (AsyncStorage, or an adapter over MMKV). Without one,
// reports wait in memory only, so a crash that kills the app is lost unless the native part saved it.
async function getItem(key) {
  try {
    return cfg && cfg.storage ? await cfg.storage.getItem(key) : null;
  } catch (e) {
    return null;
  }
}
async function setItem(key, value) {
  try {
    if (cfg && cfg.storage) await cfg.storage.setItem(key, value);
  } catch (e) {
    /* ignore */
  }
}

async function readQueue() {
  if (!cfg || !cfg.storage) return memoryQueue.slice();
  try {
    const raw = await getItem(QUEUE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}
async function writeQueue(list) {
  const kept = list.slice(-MAX_QUEUE);
  if (!cfg || !cfg.storage) memoryQueue = kept;
  else await setItem(QUEUE_KEY, JSON.stringify(kept));
}

async function post(kind, body) {
  const res = await fetch(`${cfg.url}/api/monitor/ingest/${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Monitor-Key': cfg.key },
    body: JSON.stringify(body),
  });
  // A refused report (bad key, bad body) is dropped; a server or network failure is kept for later.
  if (res.status >= 500 || res.status === 429) throw new Error(`monitor ${res.status}`);
  return res.ok;
}

async function enqueue(kind, body) {
  const list = await readQueue();
  list.push({ kind, body });
  await writeQueue(list);
}

/** Sends what is waiting: queued reports and crashes the native part saved. */
async function flush() {
  if (!cfg) return;
  if (Native && Native.takePendingReports) {
    try {
      // Each one is JSON: a JS crash saved as it happened ({ js: true, body }), or a native crash or ANR.
      const pending = await Native.takePendingReports();
      for (const raw of pending || []) {
        let p = null;
        try {
          p = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch (e) {
          p = null;
        }
        if (!p) continue;
        await enqueue('errors', p.js ? p.body : nativeReport(p));
      }
    } catch (e) {
      /* ignore */
    }
  }
  const list = await readQueue();
  if (!list.length) return;
  const left = [];
  for (const item of list) {
    try {
      await post(item.kind, item.body);
    } catch (e) {
      left.push(item);
    }
  }
  await writeQueue(left);
}

function memoryNow() {
  if (Native && Native.memorySync) {
    try {
      const m = Native.memorySync();
      if (m && typeof m === 'object') return { freeMemoryMb: m.freeMemoryMb, totalMemoryMb: m.totalMemoryMb };
    } catch (e) {
      /* ignore */
    }
  }
  return {};
}

function base() {
  return {
    release: cfg.release || appInfo.appVersion,
    build: cfg.build || appInfo.build,
    device: Object.assign({}, device, memoryNow()),
    sessionId,
    userId: userId || undefined,
    installId: installId || undefined,
  };
}

function report(error, kind, fatal, extra) {
  const e = error instanceof Error ? error : new Error(typeof error === 'string' ? error : JSON.stringify(error));
  return Object.assign(base(), {
    kind,
    fatal,
    type: e.name || 'Error',
    message: String(e.message || 'Error').slice(0, 4000),
    stack: e.stack ? String(e.stack).slice(0, 16000) : undefined,
    breadcrumbs: crumbs.slice(),
    timestamp: new Date().toISOString(),
  }, extra || {});
}

/** A crash the native part saved: it carries the session it ended and the time it happened. */
function nativeReport(p) {
  return {
    kind: p.kind === 'anr' ? 'anr' : 'crash',
    fatal: true,
    type: p.type || (p.kind === 'anr' ? 'ApplicationNotResponding' : 'NativeCrash'),
    message: String(p.message || 'The app stopped').slice(0, 4000),
    stack: p.stack ? String(p.stack).slice(0, 16000) : undefined,
    timestamp: p.timestamp ? new Date(Number(p.timestamp)).toISOString() : new Date().toISOString(),
    sessionId: p.sessionId || undefined,
    release: p.release || cfg.release || appInfo.appVersion,
    build: p.build || cfg.build || appInfo.build,
    userId: p.userId || undefined,
    installId: installId || undefined,
    device: Object.assign({}, device, p.freeMemoryMb != null ? { freeMemoryMb: p.freeMemoryMb } : {}),
  };
}

/** Saves a report so it survives the app dying: on the device through the native part, else in storage. */
function persist(body) {
  if (Native && Native.saveReportSync) {
    try {
      if (Native.saveReportSync(JSON.stringify({ js: true, body }))) return Promise.resolve();
    } catch (e) {
      /* fall back */
    }
  }
  return enqueue('errors', body);
}

function startSession(now) {
  sessionId = id();
  if (Native && Native.setSession) {
    try {
      Native.setSession(sessionId, cfg.release || appInfo.appVersion || '', cfg.build || appInfo.build || '', userId || '');
    } catch (e) {
      /* ignore */
    }
  }
  const body = Object.assign(base(), { startedAt: new Date(now || Date.now()).toISOString() });
  post('sessions', body).catch(() => enqueue('sessions', body));
}

function installHandlers() {
  const EU = global.ErrorUtils;
  if (EU && EU.getGlobalHandler && EU.setGlobalHandler) {
    const previous = EU.getGlobalHandler();
    EU.setGlobalHandler((error, isFatal) => {
      try {
        const body = report(error, isFatal ? 'crash' : 'unhandled', Boolean(isFatal));
        if (isFatal) persist(body);
        else post('errors', body).catch(() => enqueue('errors', body));
      } catch (e) {
        /* never block the app's own handler */
      }
      if (previous) previous(error, isFatal);
    });
  }
  const hermes = global.HermesInternal;
  if (cfg.promiseRejections !== false && hermes && hermes.enablePromiseRejectionTracker) {
    hermes.enablePromiseRejectionTracker({
      allRejections: true,
      onUnhandled: (_id, rejection) => {
        const e = rejection instanceof Error ? rejection : new Error(String(rejection));
        if (!(rejection instanceof Error)) e.name = 'UnhandledPromiseRejection';
        const body = report(e, 'unhandled', false);
        post('errors', body).catch(() => enqueue('errors', body));
      },
      onHandled: () => {},
    });
  }
}

// The JS thread blocked: a timer that should tick every second ran late by more than blockedMs while the app was
// in front. Sent as a non-fatal report; Android ANRs that killed the app come from the native part.
function startWatchdog() {
  const limit = cfg.jsBlockedMs === 0 ? 0 : cfg.jsBlockedMs || 5000;
  if (!limit) return;
  let last = Date.now();
  watchdog = setInterval(() => {
    const now = Date.now();
    const late = now - last - 1000;
    last = now;
    if (late > limit && AppState.currentState === 'active') {
      const e = new Error(`The JS thread was blocked for ${Math.round(late)} ms`);
      e.name = 'JsThreadBlocked';
      const body = report(e, 'unhandled', false);
      post('errors', body).catch(() => enqueue('errors', body));
    }
  }, 1000);
  watchdog.reset = () => {
    last = Date.now();
  };
}

function onAppState(state) {
  addBreadcrumb(`App ${state}`, 'app');
  if (state === 'active') {
    if (watchdog && watchdog.reset) watchdog.reset();
    if (backgroundAt && Date.now() - backgroundAt > NEW_SESSION_AFTER_MS) startSession();
    backgroundAt = null;
    flush();
  } else if (state === 'background') {
    backgroundAt = Date.now();
    if (Native && Native.markBackground) {
      try {
        Native.markBackground();
      } catch (e) {
        /* ignore */
      }
    }
  }
}

async function collectDevice() {
  let info = {};
  if (Native && Native.getDeviceInfo) {
    try {
      info = (await Native.getDeviceInfo()) || {};
    } catch (e) {
      info = {};
    }
  }
  const given = cfg.deviceInfo || {};
  device = {
    model: given.model || info.model,
    manufacturer: given.manufacturer || info.manufacturer,
    os: Platform.OS,
    osVersion: String(given.osVersion || info.osVersion || Platform.Version || ''),
    totalMemoryMb: given.totalMemoryMb || info.totalMemoryMb,
    freeMemoryMb: info.freeMemoryMb,
  };
  appInfo = { appVersion: given.appVersion || info.appVersion, build: given.build || info.build };
}

/**
 * Starts crash reporting. Options: url and key (required); release and build (else the app's own version and build
 * number); storage (AsyncStorage or an adapter); userId; deviceInfo ({ model, osVersion, appVersion, build,
 * totalMemoryMb }, for Expo Go without the native part); jsBlockedMs (default 5000, 0 turns it off);
 * promiseRejections (default true).
 */
async function init(options) {
  if (cfg) return;
  if (!options || !options.url || !options.key) throw new Error('monitor.init needs url and key');
  cfg = Object.assign({}, options, { url: String(options.url).replace(/\/+$/, '') });
  userId = options.userId || null;
  installHandlers();
  await collectDevice();
  installId = await getItem(INSTALL_KEY);
  if (!installId) {
    installId = id();
    await setItem(INSTALL_KEY, installId);
  }
  // Crashes from the last run first, so they keep the session they ended; then this run's session.
  await flush();
  startSession();
  appStateSub = AppState.addEventListener ? AppState.addEventListener('change', onAppState) : null;
  startWatchdog();
}

function setUser(id) {
  userId = id ? String(id) : null;
  if (Native && Native.setSession && sessionId) {
    try {
      Native.setSession(sessionId, cfg.release || appInfo.appVersion || '', cfg.build || appInfo.build || '', userId || '');
    } catch (e) {
      /* ignore */
    }
  }
}

function addBreadcrumb(message, category) {
  crumbs.push({ at: new Date().toISOString(), category: category || 'app', message: String(message).slice(0, 300) });
  if (crumbs.length > MAX_CRUMBS) crumbs = crumbs.slice(-MAX_CRUMBS);
}

/** A screen change, as a breadcrumb; call it from your navigation's state listener. */
function trackScreen(name) {
  addBreadcrumb(`Screen ${name}`, 'navigation');
}

/** Sends an error you caught yourself. */
function captureException(error, opts) {
  if (!cfg) return Promise.resolve();
  const fatal = Boolean(opts && opts.fatal);
  const body = report(error, fatal ? 'crash' : 'unhandled', fatal);
  return post('errors', body).catch(() => enqueue('errors', body));
}

/** Crashes the app in native code, to test the setup. Needs the native part. */
function testNativeCrash() {
  if (Native && Native.testCrash) Native.testCrash();
  else throw new Error('The native part is not installed, so only JS crashes can be tested');
}

function stop() {
  if (watchdog) clearInterval(watchdog);
  if (appStateSub && appStateSub.remove) appStateSub.remove();
  cfg = null;
}

module.exports = { init, setUser, addBreadcrumb, trackScreen, captureException, flush, testNativeCrash, stop, hasNative: () => Boolean(Native) };
