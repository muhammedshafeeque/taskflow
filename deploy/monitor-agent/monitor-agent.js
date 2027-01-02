#!/usr/bin/env node
// Monitor server agent (AUT-424). Sends this server's CPU, memory, disk and load to Monitor every minute.
//
//   MONITOR_URL=https://atrium.example.com MONITOR_KEY=mntr_... node monitor-agent.js
//
// MONITOR_KEY is a Monitor app key (Monitor > project > Setup). Optional: MONITOR_DISKS=/,/data (mounts to report,
// default /), MONITOR_INTERVAL_SECONDS (default 60), MONITOR_HOST (default the hostname).
// Needs Node 18.15 or later and nothing else. It only reads these numbers and changes nothing on the machine.
'use strict';
const os = require('os');
const fs = require('fs');

const url = (process.env.MONITOR_URL || '').replace(/\/+$/, '');
const key = process.env.MONITOR_KEY || '';
if (!url || !key) {
  console.error('Set MONITOR_URL to your server address and MONITOR_KEY to a Monitor app key.');
  process.exit(1);
}
const mounts = (process.env.MONITOR_DISKS || '/').split(',').map((m) => m.trim()).filter(Boolean);
const intervalMs = Math.max(15, Number(process.env.MONITOR_INTERVAL_SECONDS || 60)) * 1000;
const host = process.env.MONITOR_HOST || os.hostname();

function cpuTimes() {
  return os.cpus().reduce(
    (acc, c) => {
      const t = c.times;
      acc.idle += t.idle;
      acc.total += t.user + t.nice + t.sys + t.idle + t.irq;
      return acc;
    },
    { idle: 0, total: 0 }
  );
}

function memory() {
  const total = os.totalmem();
  // MemAvailable counts page cache as free, as `free` does; os.freemem() does not on Linux.
  try {
    const m = fs.readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+) kB/);
    if (m) return { total, used: total - Number(m[1]) * 1024 };
  } catch {
    /* not Linux */
  }
  return { total, used: total - os.freemem() };
}

function disks() {
  return mounts.flatMap((mount) => {
    try {
      const s = fs.statfsSync(mount);
      const total = s.blocks * s.bsize;
      const used = (s.blocks - s.bavail) * s.bsize;
      return [{ mount, usedBytes: used, totalBytes: total }];
    } catch {
      return [];
    }
  });
}

let last = cpuTimes();
async function send() {
  const now = cpuTimes();
  const total = now.total - last.total;
  const cpuPercent = total > 0 ? Math.round((1 - (now.idle - last.idle) / total) * 1000) / 10 : 0;
  last = now;
  const mem = memory();
  const [load1, load5, load15] = os.loadavg();
  const body = {
    host,
    os: `${os.type()} ${os.release()}`,
    cpus: os.cpus().length,
    cpuPercent,
    memUsedBytes: mem.used,
    memTotalBytes: mem.total,
    disks: disks(),
    load1,
    load5,
    load15,
    timestamp: new Date().toISOString(),
  };
  try {
    const res = await fetch(`${url}/api/monitor/ingest/metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Monitor-Key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error(`monitor-agent: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
  } catch (err) {
    console.error(`monitor-agent: ${err && err.message ? err.message : err}`);
  }
}

setTimeout(function tick() {
  send().finally(() => setTimeout(tick, intervalMs));
}, 5000);
