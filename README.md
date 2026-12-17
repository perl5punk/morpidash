# pi-dash

A small, zero-dependency dashboard showing the health and links of all websites
served on a Raspberry Pi over Tailscale.

**URL (via tailnet):** `https://<tailnet-ip>:9090` (or `https://<magicdns>:9090`
from any device on the tailnet)

> Served through the tailscale docker container via a `serve.json` entry
> (HTTPS, port 9090 → host). Service links on the dashboard use `https://`
> for the same reason.

Placeholders used throughout this README: `<tailnet-ip>`, `<magicdns>`,
`<lan-ip>` (the host's LAN address) and `<dash-unit>` (the dashboard's
systemd user unit) — substitute your own values.

## What it shows

Three tabs: **Services**, **Hidden**, **Containers**.

- Per-service status: **up / degraded / down**, HTTP status + response time
- Docker container state (running / healthy / unhealthy)
- Per-service **CPU % and memory** (docker stats by container name; host
  services via `procPattern` matching in `/proc`)
- Host stats: uptime, CPU, load, memory, disk, tailnet address
- **CPU graph**: last 30 minutes of 15-second samples, plus current % and 30-min average
- **Hidden tab**: services you hid with the **Hide** button, or that were
  auto-hidden after being offline for `auto_hide_after_days` (default 3)
- One-click links to each service (built from MagicDNS / tailnet IP)
- Auto-refresh (default 20 s) with a manual refresh button

## API endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | services, host stats, per-service cpu/mem, hidden flags |
| `GET /api/history` | 30-min rolling cpu/mem samples (15 s interval) |
| `GET /api/docker` | running containers with live cpu/mem/net stats |
| `POST /api/hide` | `{"name":"...","hidden":true\|false}` toggle Hidden-tab membership |
| `GET /api/config` | raw services.json |

## Tracked services

See `services-example.json` for a complete example configuration
(IPs/host addresses are placeholders there, too).

## Files

- `server.js` — Node server: static files + the API endpoints above
- `public/index.html` — dashboard UI (dark theme, tabs, canvas graph, no external assets)
- `services.json` — **edit this to add/remove services** (gitignored)
- `services-example.json` — committed copy of the intended config, sanitized
- `state.json` — hidden services + down-since timestamps (auto-written)
- `history.json` — cpu/mem sample ring for the graph (auto-written every 5 min and on exit)

## Adding a service

Append to `services.json`:

```json
{
  "name": "My New Site",
  "port": 1234,
  "path": "/",
  "source": "docker",        // or "host"
  "container": "mysite",     // exact docker container name when source is docker
  "procPattern": "mysite",   // for source "host": substring matched against /proc/*/cmdline (enables cpu/mem)
  "description": "optional description"
}
```

Config is read at startup, so restart the service after editing
(`<dash-unit>` is the dashboard's systemd user unit):

```bash
systemctl --user restart <dash-unit>
```

## Running / managing

```bash
systemctl --user status  <dash-unit>            # status
systemctl --user restart <dash-unit>            # restart after editing services.json
journalctl --user -u <dash-unit> -f             # follow logs
```

The service is enabled with user lingering, so it starts at boot even with no
login session.

## Notes

- The server binds `0.0.0.0:9090`, so it is also reachable on the local network
  — same exposure model as the other services on this host.
- **Tailnet access goes through `tailscale serve`**: a tailscale docker
  container owns the tailnet endpoint, so every service needs an entry in the
  deployment's `serve.json` (TCP + Web sections, proxying to
  `<lan-ip>:<port>` or a docker bridge gateway). After editing serve.json,
  restart the container: `docker restart tailscale`. Direct
  `http://<tailnet-ip>:<port>` does *not* work without a serve entry.
- Tailnet IP and MagicDNS name are resolved via
  `docker exec tailscale tailscale ip -4` / `tailscale status --json`
  (cached 60 s); if the tailscale container is down, links fall back to `127.0.0.1`.
- Status levels: `up` = HTTP < 400 and container running (healthy if it has a
  healthcheck); `degraded` = HTTP reachable but ≥ 400, or container
  unhealthy/starting; `down` = no HTTP response or container not running.
- **Hiding**: the Hide button and the 3-day auto-hide both persist to `state.json`;
  unhiding restarts the auto-hide timer, and `auto_hide_after_days: 0` disables auto-hide.
- **Per-container memory caveat**: if the host's kernel cmdline contains
  `cgroup_disable=memory`, `docker stats` reports `0B / 0B` for memory. The
  dashboard works around it by summing the RSS of each container's processes
  via `cgroup.procs`. Removing such a boot parameter (and rebooting) restores
  native memory stats **and** makes docker memory limits enforceable — the
  fallback stays harmless either way.
