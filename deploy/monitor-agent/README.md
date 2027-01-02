# Monitor server agent

Sends a server's CPU, memory, disk and load to Monitor every minute (AUT-424), so the project's **Servers** page
shows charts for the last day and week, and the **Server disk, CPU or memory high** and **Server stopped reporting**
alert triggers can fire.

1. In Monitor, open the project's **Setup** and copy an app key (the app the server belongs to, such as the API).
2. On the server, with Node 18.15 or later:

```sh
MONITOR_URL=https://your-server MONITOR_KEY=mntr_xxx MONITOR_DISKS=/,/data node monitor-agent.js
```

Keep it running with pm2 (`pm2 start monitor-agent.js --name monitor-agent`) or a systemd service. It reads only
these numbers and changes nothing on the machine.

Other tools can post the same JSON to `POST /api/monitor/ingest/metrics` with the `X-Monitor-Key` header:

```json
{ "host": "web-01", "cpuPercent": 42.5, "memUsedBytes": 3200000000, "memTotalBytes": 8000000000,
  "disks": [{ "mount": "/", "usedBytes": 40000000000, "totalBytes": 80000000000 }], "load1": 0.8 }
```

Metrics are kept for 14 days, like the other telemetry.
