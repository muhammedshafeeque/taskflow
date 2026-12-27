# Atrium discovery agent

Keeps the asset inventory current (AUT-210). Each run reports one machine to Atrium: hostname, serial number,
MAC and IP addresses, operating system, CPU cores, RAM and installed packages.

1. In Atrium, open **Assets > Discovery > Keys** and make a key. Copy it; it is shown once.
2. On the machine, run it from cron, for example every hour:

```sh
0 * * * * ATRIUM_URL=https://atrium.example.com ATRIUM_DISCOVERY_KEY=atd_xxx /usr/local/bin/atrium-discovery.sh
```

What Atrium does with a report:

- It matches the machine to an asset by serial number, then hostname, then MAC address, and updates that asset
  (operating system, IP address, installed software, last seen) and any configuration item with the same hostname.
- It never makes an asset on its own. A machine nobody recorded, or one that matches two assets, waits in
  **Discovery > Review queue** until someone links it or adds it.
- Assets that reported before and have not reported for the number of days set in Discovery settings show as stale.

Other tools can send the same JSON to `POST /api/assets/discovery/report` with the `X-Discovery-Key` header,
one device or a list of up to 200:

```json
{ "hostname": "web-01", "serial": "ABC123", "macs": ["00:1a:2b:3c:4d:5e"], "ips": ["10.0.0.5"],
  "os": "Ubuntu 24.04", "cpu": 4, "ramGb": 16, "software": [{ "name": "nginx", "version": "1.24" }] }
```
