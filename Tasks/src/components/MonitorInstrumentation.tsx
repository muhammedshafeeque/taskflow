import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import {
  isMonitorClientEnabled,
  monitorError,
  monitorPresence,
  monitorReleaseOnce,
  monitorSessionId,
  monitorVital,
} from '../lib/monitorClient';

let globalsInstalled = false;

function installBrowserHooks() {
  if (globalsInstalled || !isMonitorClientEnabled()) return;
  globalsInstalled = true;

  window.addEventListener('error', (event) => {
    monitorError(event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    monitorError(event.reason);
  });

  // The page the browser opened first: vitals are about its load (AUT-429).
  const firstPage = window.location.pathname;
  try {
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav?.responseStart) monitorVital('ttfb', Math.round(nav.responseStart), firstPage);
    const sendLoad = () => {
      const n = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      if (n?.loadEventEnd) monitorVital('load', Math.round(n.loadEventEnd), firstPage);
    };
    if (document.readyState === 'complete') window.setTimeout(sendLoad, 0);
    else window.addEventListener('load', () => window.setTimeout(sendLoad, 0), { once: true });
  } catch {
    /* ignore */
  }

  try {
    const fcp = new PerformanceObserver((list) => {
      const e = list.getEntries().find((x) => x.name === 'first-contentful-paint');
      if (e) monitorVital('fcp', Math.round(e.startTime), firstPage);
    });
    fcp.observe({ type: 'paint', buffered: true });
  } catch {
    /* ignore */
  }

  // INP: the slowest interaction, sent once when the page is hidden.
  try {
    let worst = 0;
    const inp = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const e = entry as PerformanceEntry & { interactionId?: number };
        if (e.interactionId && e.duration > worst) worst = e.duration;
      }
    });
    inp.observe({ type: 'event', buffered: true, durationThreshold: 40 } as PerformanceObserverInit);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && worst > 0) {
        monitorVital('inp', Math.round(worst));
        worst = 0;
      }
    });
  } catch {
    /* ignore */
  }

  try {
    const lcp = new PerformanceObserver((list) => {
      const last = list.getEntries().at(-1);
      if (last) monitorVital('lcp', Math.round(last.startTime), firstPage);
    });
    lcp.observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {
    /* ignore */
  }

  try {
    const cls = new PerformanceObserver((list) => {
      let value = 0;
      for (const entry of list.getEntries()) {
        const e = entry as PerformanceEntry & { value?: number; hadRecentInput?: boolean };
        if (!e.hadRecentInput) value += e.value ?? 0;
      }
      if (value) monitorVital('cls', Number(value.toFixed(4)), firstPage);
    });
    cls.observe({ type: 'layout-shift', buffered: true });
  } catch {
    /* ignore */
  }

  monitorReleaseOnce();
}

export function MonitorInstrumentation() {
  const { user } = useAuth();
  const location = useLocation();

  useEffect(() => {
    installBrowserHooks();
  }, []);

  useEffect(() => {
    if (!isMonitorClientEnabled()) return;
    const sessionId = monitorSessionId();
    const page = `${location.pathname}${location.search}`;
    const beat = () => monitorPresence(sessionId, page, user?.id);
    beat();
    const timer = window.setInterval(beat, 25000);
    return () => window.clearInterval(timer);
  }, [location.pathname, location.search, user?.id]);

  return null;
}
