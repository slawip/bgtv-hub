# BGTV Hub

Bulgarian live TV streaming through Stremio and IPTV players, with an integrated OwnTV bridge.

## Features

### Stremio addon
- Bulgarian live TV channel catalogue
- Channel logos and thumbnails
- Fresh HLS stream URLs on playback
- No account or subscription required

### OwnTV IPTV bridge
- Dynamically generated M3U playlist
- HLS playlist and media segment proxying
- Highest-bandwidth HLS variant selection
- Stable stream per channel: the source site hands out a random CDN node on every lookup and each node numbers its playlist differently, so the bridge keeps a channel on one node until its token nears expiry, and asks again for the same node when it has to refresh
- Automatic stream URL refresh after authentication failures
- Protection against unsafe external URLs and redirects
- Web dashboard and automatic health monitoring of every channel (see below)

## Requirements

- Node.js 18.17 or newer
- npm

## Installation

```bash
git clone https://github.com/slawip/bgtv-hub.git
cd bgtv-hub
npm install
```

## Usage

Start the Stremio addon:

```bash
npm start
```

Start the OwnTV IPTV bridge:

```bash
npm run start:bridge
```

By default, the bridge serves the playlist at `http://localhost:7001/playlist.m3u`. Add that URL to your IPTV player, using your computer's LAN IP instead of `localhost` for other devices.

## Configuration

| Variable | Default | Used by | Description |
|----------|---------|---------|-------------|
| `PORT` | `7000` | Stremio addon | Port of the Stremio addon |
| `BRIDGE_PORT` | `7001` | OwnTV bridge | Port of the OwnTV IPTV bridge |
| `PUBLIC_BASE_URL` | *(from request)* | OwnTV bridge | Base URL written into playlists, e.g. `http://192.168.1.50:7001`. Set it when running behind a reverse proxy |
| `MONITOR_ENABLED` | `1` | OwnTV bridge | Set to `0` to turn the health monitor off |
| `MONITOR_INTERVAL_MS` | `300000` | OwnTV bridge | Time between check cycles (minimum 60000) |
| `MONITOR_CONCURRENCY` | `3` | OwnTV bridge | Channels checked in parallel (1-5) |
| `MONITOR_SLOW_MS` | `4000` | OwnTV bridge | A check slower than this is marked "slow" |
| `MONITOR_LOG` | `monitor-events.log` | OwnTV bridge | Where the event log is written |
| `STREAM_CACHE_MAX_MIN` | `360` | OwnTV bridge | Longest time (minutes) a channel keeps the same upstream stream URL before it is re-resolved |

## Dashboard and health monitoring

While the bridge runs, open `http://localhost:7001/dashboard` (or your PC's LAN IP).

The monitor checks every channel the way a player would: it resolves the stream, fetches the playlist and fetches a media segment. For each channel the dashboard shows:

- **Status:** `up`, `slow`, `stalled` (the live playlist is not advancing), `failing` (one failed check) or `down` (two in a row)
- latency, time of the last check, the result of the last 30 checks and the last error
- bridge counters (token refreshes, refused CDN switches, proxy errors) and a recent-events list

Status changes are also written to `monitor-events.log` and to the service log. A "sequence went backwards" warning means the upstream site served two different streams for the same channel.

Other endpoints: `GET /healthz` (liveness) and `GET /api/status` (the dashboard's JSON). The dashboard has no login, so keep the bridge on your home network.

## Running the bridge as a service (systemd, user)

Create `~/.config/systemd/user/bgtv-bridge.service`:

```ini
[Unit]
Description=BGTV IPTV Bridge

[Service]
Type=simple
WorkingDirectory=%h/bgtv-hub
ExecStart=/usr/bin/node %h/bgtv-hub/iptv-bridge.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Then enable it, and allow it to start at boot without an active login:

```bash
systemctl --user daemon-reload
systemctl --user enable --now bgtv-bridge
loginctl enable-linger "$USER"
```

## Docker

Build and start the Stremio addon:

```bash
docker compose up -d --build
```

The addon will be available at `http://localhost:7000`.

The OwnTV bridge is optional and uses a Compose profile:

```bash
docker compose --profile bridge up -d --build
```

The playlist will be at `http://localhost:7001/playlist.m3u`. Don't start it on a machine where another bridge already uses port 7001.

## Security

The bridge only needs to be reachable from your local network. It refuses private and internal addresses, but `/proxy` will fetch any public URL it is given, so do not expose port 7001 to the internet (no port forwarding, no public tunnel) unless you add access control in front of it.

## Disclaimer

This project does not host or distribute any content. It only proxies publicly available streams. Users are responsible for complying with local laws and the terms of the stream providers.

## Credits

Based on BGTV Stremio: https://github.com/hjelev/bgtv-stremio. This fork adds the OwnTV IPTV bridge and related improvements.
