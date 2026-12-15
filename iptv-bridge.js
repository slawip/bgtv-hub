'use strict';

const express = require('express');
const axios = require('axios');
const dns = require('dns').promises;
const ipaddr = require('ipaddr.js');
const { pipeline } = require('stream');
const fs = require('fs');
const path = require('path');
const { getCatalog, getStream } = require('./scraper');
const { createMonitor } = require('./monitor');

const app = express();
app.disable('x-powered-by');
const PORT = Number(process.env.BRIDGE_PORT) || 7001;
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const SOURCE = 'https://www.seirsanduk.us/';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
  Referer: SOURCE
};

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

// Counters shown on the dashboard.
const startedAt = Date.now();
const stats = {
  playRequests: 0,
  proxyRequests: 0,
  tokenRefreshes: 0,
  cdnSwitchRefusals: 0,
  proxyErrors: 0,
  streamHostSwitches: 0
};

// ---------------------------------------------------------------------------
// Sticky stream resolution.
// The source site hands out a random CDN node on every lookup, and each node
// numbers its playlists differently (MEDIA-SEQUENCE values can be thousands
// apart). A player that is moved between nodes mid-playback stalls and
// re-buffers. So each channel keeps its URL until shortly before the token
// expires, and when a refresh is needed we ask again until the source returns
// the same CDN node as before.
// ---------------------------------------------------------------------------
const streamCache = new Map(); // channelId -> { url, expires }
const lastHosts = new Map();   // channelId -> CDN host last used (survives cache resets)
const inflight = new Map();    // channelId -> Promise<string|null>

const STREAM_CACHE_MAX_MS =
  Math.max(5, Number(process.env.STREAM_CACHE_MAX_MIN) || 360) * 60 * 1000;
const SAME_HOST_TRIES = 5;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (_) {
    return null;
  }
}

function computeExpiry(url) {
  const fallback = Date.now() + 30 * 60 * 1000;

  try {
    const e = Number(new URL(url).searchParams.get('e'));

    if (e > 0) {
      // `e` is a unix-seconds expiry: refresh 5 minutes early, never hold a
      // URL longer than STREAM_CACHE_MAX_MS.
      return Math.min(e * 1000 - 5 * 60 * 1000, Date.now() + STREAM_CACHE_MAX_MS);
    }
  } catch (_) {}

  return fallback;
}

async function resolveStream(channelId, { force = false } = {}) {
  if (!force) {
    const hit = streamCache.get(channelId);
    if (hit && hit.expires > Date.now()) return hit.url;
  }

  if (inflight.has(channelId)) return inflight.get(channelId);

  const promise = (async () => {
    let url = await getStream(channelId);

    if (!url) return null;

    const preferred = lastHosts.get(channelId);

    // Got a different CDN node than before: ask again a few times to get the
    // original one back.
    if (preferred && hostOf(url) !== preferred) {
      for (let i = 0; i < SAME_HOST_TRIES; i++) {
        const retry = await getStream(channelId).catch(() => null);

        if (retry && hostOf(retry) === preferred) {
          url = retry;
          break;
        }
      }

      if (hostOf(url) !== preferred) {
        stats.streamHostSwitches++;
        console.log(`Stream for ${channelId} moved from ${preferred} to ${hostOf(url)}.`);
      }
    }

    lastHosts.set(channelId, hostOf(url));
    streamCache.set(channelId, { url, expires: computeExpiry(url) });
    return url;
  })().finally(() => inflight.delete(channelId));

  inflight.set(channelId, promise);
  return promise;
}

// Validate a URL and pin its connection to a verified public IP.
async function getPublicLookup(target) {
  if (
    !['https:', 'http:'].includes(target.protocol) ||
    !target.hostname ||
    target.username ||
    target.password
  ) {
    throw new Error('Invalid stream URL.');
  }

  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  let addresses;

  if (ipaddr.isValid(hostname)) {
    const address = ipaddr.process(hostname);
    addresses = [{
      address: address.toString(),
      family: address.kind() === 'ipv4' ? 4 : 6
    }];
  } else {
    addresses = await dns.lookup(hostname, {
      all: true,
      verbatim: true
    });
  }

  if (!addresses.length) {
    throw new Error('Stream hostname did not resolve.');
  }

  // Reject the hostname if ANY resolved address is non-public.
  for (const entry of addresses) {
    const address = ipaddr.process(entry.address);

    if (address.range() !== 'unicast') {
      throw new Error('Stream URL resolves to a non-public IP address.');
    }
  }

  // Pin the connection to a validated address (prefer IPv4).
  const selected = addresses.find(a => a.family === 4) || addresses[0];

  // Node 20+ may call lookup with { all: true } and expects an array.
  return (_hostname, opts, callback) => {
    if (opts && opts.all) {
      callback(null, [{ address: selected.address, family: selected.family }]);
    } else {
      callback(null, selected.address, selected.family);
    }
  };
}

// Make an HTTP request while validating every redirect destination.
async function safeAxiosGet(url, options = {}) {
  let target = new URL(url);

  for (let attempt = 0; attempt <= MAX_REDIRECTS; attempt++) {
    const lookup = await getPublicLookup(target);

    const response = await axios.get(target.href, {
      ...options,
      headers: options.headers || HEADERS,
      lookup,
      proxy: false,
      maxRedirects: 0,
      validateStatus: status =>
        (status >= 200 && status < 300) ||
        REDIRECT_CODES.has(status)
    });

    if (!REDIRECT_CODES.has(response.status)) {
      response.finalUrl = target.href;
      return response;
    }

    const location = response.headers.location;

    if (response.data && typeof response.data.destroy === 'function') {
      response.data.destroy();
    }

    if (!location) {
      throw new Error('Redirect response has no destination.');
    }

    if (attempt === MAX_REDIRECTS) {
      throw new Error('Too many stream redirects.');
    }

    target = new URL(location, target);
  }

  throw new Error('Too many stream redirects.');
}

function makeProxyUrl(url, baseUrl, localBase, channelId) {
  const absoluteUrl = new URL(url, baseUrl).href;

  return `${localBase}/proxy/${encodeURIComponent(channelId)}?url=${encodeURIComponent(absoluteUrl)}`;
}

// Select the highest-bandwidth HLS variant, then rewrite its URLs.
function rewritePlaylist(content, sourceUrl, localBase, channelId) {
  const lines = content.split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    if (!trimmed.startsWith('#EXT-X-STREAM-INF:')) {
      continue;
    }

    const bandwidthMatch = trimmed.match(/\bBANDWIDTH=(\d+)/i);
    const bandwidth = bandwidthMatch
      ? Number(bandwidthMatch[1])
      : 0;

    let uriIndex = i + 1;

    while (uriIndex < lines.length && !lines[uriIndex].trim()) {
      uriIndex++;
    }

    if (
      uriIndex < lines.length &&
      !lines[uriIndex].trim().startsWith('#')
    ) {
      variants.push({
        tagIndex: i,
        uriIndex,
        bandwidth
      });
    }
  }

  if (variants.length > 1) {
    const best = variants.reduce((highest, current) =>
      current.bandwidth > highest.bandwidth ? current : highest
    );

    const linesToRemove = new Set();

    for (const variant of variants) {
      if (variant !== best) {
        linesToRemove.add(variant.tagIndex);
        linesToRemove.add(variant.uriIndex);
      }
    }

    content = lines
      .filter((_, index) => !linesToRemove.has(index))
      .join('\n');
  }

  return content.split(/\r?\n/).map(line => {
    const trimmed = line.trim();

    if (!trimmed) return line;

    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, uri) =>
        `URI="${makeProxyUrl(uri, sourceUrl, localBase, channelId)}"`
      );
    }

    return makeProxyUrl(trimmed, sourceUrl, localBase, channelId);
  }).join('\n');
}

function getLocalBase(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;

  return `${req.protocol}://${req.get('host')}`;
}

function isPlaylist(target, contentType = '') {
  return /\.m3u8$/i.test(target.pathname) ||
    contentType.toLowerCase().includes('mpegurl');
}

// Refresh a resource without switching CDN hosts during playback.
async function findFreshResource(channelId, originalTarget) {
  const originalHost = originalTarget.hostname.toLowerCase();
  const freshPlaylistUrl = await resolveStream(channelId, { force: true });

  if (!freshPlaylistUrl) {
    throw new Error('Could not resolve a fresh stream URL.');
  }

  const freshPlaylistTarget = new URL(freshPlaylistUrl);

  if (freshPlaylistTarget.hostname.toLowerCase() !== originalHost) {
    stats.cdnSwitchRefusals++;

    // The forced refresh landed on another CDN host. Don't keep it cached,
    // so the next /play reload re-resolves instead of pinning a bad host.
    streamCache.delete(channelId);

    throw new Error(
      `Refusing CDN switch during playback (${originalHost} -> ${freshPlaylistTarget.hostname}).`
    );
  }

  if (/\.m3u8$/i.test(originalTarget.pathname)) {
    return freshPlaylistTarget.href;
  }

  const response = await safeAxiosGet(freshPlaylistTarget.href, {
    responseType: 'text',
    transformResponse: [data => data],
    timeout: 15000
  });

  if (new URL(response.finalUrl).hostname.toLowerCase() !== originalHost) {
    throw new Error('Refusing playlist redirect to a different CDN host.');
  }

  const originalName = originalTarget.pathname.split('/').pop();
  const lines = response.data.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const candidates = [];

    if (trimmed.startsWith('#')) {
      const matches = [...trimmed.matchAll(/URI="([^"]+)"/g)];
      for (const match of matches) candidates.push(match[1]);
    } else {
      candidates.push(trimmed);
    }

    for (const candidate of candidates) {
      try {
        const candidateUrl = new URL(candidate, response.finalUrl);
        const candidateName = candidateUrl.pathname.split('/').pop();

        if (
          candidateName === originalName &&
          candidateUrl.hostname.toLowerCase() === originalHost
        ) {
          return candidateUrl.href;
        }
      } catch (_) {}
    }
  }

  throw new Error(
    'The original segment is unavailable on the current CDN host.'
  );
}

// Fetch a channel's playlist from the cached stream URL. If the cached URL has
// expired (401/403/404/410), resolve a fresh one once and retry.
async function fetchChannelPlaylist(id) {
  const options = {
    responseType: 'text',
    transformResponse: [data => data],
    timeout: 20000
  };

  let streamUrl = await resolveStream(id);

  if (!streamUrl) return null;

  try {
    return await safeAxiosGet(streamUrl, options);
  } catch (err) {
    const status = err.response?.status;

    if (![401, 403, 404, 410].includes(status)) throw err;

    console.log(`Cached stream for ${id} rejected (HTTP ${status}). Resolving a new one.`);

    streamCache.delete(id);
    streamUrl = await resolveStream(id, { force: true });

    if (!streamUrl) return null;

    return safeAxiosGet(streamUrl, options);
  }
}

// Export the channel list as M3U.
app.get('/playlist.m3u', async (req, res) => {
  try {
    const channels = await getCatalog();
    const localBase = getLocalBase(req);

    const entries = channels.map(channel => {
      const id = channel.id.replace(/^bgtv_/, '');
      // The addon stores local logos behind a __host__ placeholder that only
      // index.js rewrites; the bridge serves no images, so use the source URL.
      const logo = (channel.logo || '').replace(
        /^http:\/\/__host__\/images\/tvlogo\//,
        `${SOURCE}images/tvlogo/`
      );
      const name = channel.name.replace(/[\r\n"]/g, ' ');

      return (
        `#EXTINF:-1 tvg-logo="${logo}" group-title="Bulgarian TV",${name}\n` +
        `${localBase}/play/${encodeURIComponent(id)}`
      );
    });

    res.type('application/x-mpegURL');
    res.send('#EXTM3U\n' + entries.join('\n') + '\n');
  } catch (err) {
    console.error('Playlist error:', err.message);
    res.status(502).send('Could not load the BGTV channel list.');
  }
});

// Resolve a BGTV channel and return its rewritten HLS playlist.
app.get('/play/:id', async (req, res) => {
  const id = req.params.id;
  stats.playRequests++;

  try {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      return res.status(400).send('Invalid channel ID');
    }

    const response = await fetchChannelPlaylist(id);

    if (!response) {
      return res.status(502).send('Could not resolve this channel.');
    }

    const playlist = rewritePlaylist(
      response.data,
      response.finalUrl,
      getLocalBase(req),
      id
    );

    res.type('application/vnd.apple.mpegurl').send(playlist);
  } catch (err) {
    console.error('Playback error:', err.message);

    // Drop the cached URL so the next request re-resolves a fresh one.
    streamCache.delete(id);

    if (!res.headersSent && !res.destroyed) {
      res.status(502).send('Could not load the channel stream.');
    }
  }
});

// Proxy HLS playlists and segments, with one authentication refresh retry.
app.get('/proxy/:id', async (req, res) => {
  const channelId = req.params.id;
  stats.proxyRequests++;
  const controller = new AbortController();
  let clientDisconnected = false;

  if (!/^[a-zA-Z0-9_-]+$/.test(channelId)) {
    return res.status(400).send('Invalid channel ID');
  }

  const abortUpstream = () => {
    if (!res.writableEnded && !clientDisconnected) {
      clientDisconnected = true;
      controller.abort();
    }
  };

  res.on('close', () => {
    if (!res.writableEnded) abortUpstream();
  });

  try {
    if (typeof req.query.url !== 'string') {
      return res.status(400).send('Invalid stream URL');
    }

    let target = new URL(req.query.url);

    const requestHeaders = { ...HEADERS };

    if (req.headers.range) {
      requestHeaders.Range = req.headers.range;
    }

    if (req.headers['if-range']) {
      requestHeaders['If-Range'] = req.headers['if-range'];
    }

    let response;

    try {
      response = await safeAxiosGet(target.href, {
        responseType: 'stream',
        timeout: 20000,
        signal: controller.signal,
        headers: requestHeaders
      });
      target = new URL(response.finalUrl);
    } catch (err) {
      const status = err.response?.status;

      if (clientDisconnected || controller.signal.aborted) return;

      if (status !== 401 && status !== 403) throw err;

      if (err.response?.data?.destroy) {
        err.response.data.destroy();
      }

      console.log(
        `Authentication rejected for ${channelId} (HTTP ${status}). Refreshing stream URL.`
      );

      stats.tokenRefreshes++;

      const refreshedUrl = await findFreshResource(channelId, target);

      if (clientDisconnected || controller.signal.aborted) return;

      target = new URL(refreshedUrl);

      response = await safeAxiosGet(target.href, {
        responseType: 'stream',
        timeout: 20000,
        signal: controller.signal,
        headers: requestHeaders
      });
      target = new URL(response.finalUrl);

      console.log(`Stream refresh retry succeeded for ${channelId}.`);
    }

    if (clientDisconnected || res.destroyed) {
      response.data.destroy();
      return;
    }

    const contentType = response.headers['content-type'] || '';

    if (isPlaylist(target, contentType)) {
      const chunks = [];
      let received = 0;

      for await (const chunk of response.data) {
        received += chunk.length;

        if (received > MAX_PLAYLIST_BYTES) {
          response.data.destroy();
          throw new Error('Playlist too large.');
        }

        chunks.push(chunk);
      }

      if (clientDisconnected || res.destroyed) return;

      const content = Buffer.concat(chunks).toString('utf8');

      const rewritten = rewritePlaylist(
        content,
        target.href,
        getLocalBase(req),
        channelId
      );

      res.type('application/vnd.apple.mpegurl').send(rewritten);
      return;
    }

    // Preserve upstream status and headers needed for partial content.
    res.status(response.status);

    for (const header of [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'cache-control',
      'etag',
      'last-modified'
    ]) {
      if (response.headers[header]) {
        res.set(header, response.headers[header]);
      }
    }

    pipeline(response.data, res, err => {
      if (!err) return;

      if (
        clientDisconnected ||
        controller.signal.aborted ||
        err.code === 'ERR_STREAM_PREMATURE_CLOSE'
      ) {
        return;
      }

      console.error('Stream delivery error:', err.message);
    });

  } catch (err) {
    if (clientDisconnected || controller.signal.aborted) return;

    stats.proxyErrors++;
    console.error('Proxy error:', err.message);

    if (!res.headersSent && !res.destroyed) {
      res.status(502).send('Stream proxy failed.');
    } else if (!res.destroyed) {
      res.destroy(err);
    }
  }
});

// ---------------------------------------------------------------------------
// Health monitor and dashboard (home network only: there is no login).
// ---------------------------------------------------------------------------
const MONITOR_ENABLED = process.env.MONITOR_ENABLED !== '0';

const monitor = createMonitor({
  getCatalog,
  fetchChannelPlaylist,
  safeAxiosGet,
  intervalMs: Math.max(60 * 1000, Number(process.env.MONITOR_INTERVAL_MS) || 5 * 60 * 1000),
  concurrency: Math.min(5, Math.max(1, Number(process.env.MONITOR_CONCURRENCY) || 3)),
  slowMs: Number(process.env.MONITOR_SLOW_MS) || 4000
});

let lastManualCheck = 0;

// Simple liveness probe for Docker / systemd / scripts.
app.get('/healthz', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, uptimeSec: Math.round(process.uptime()) });
});

app.get('/dashboard', (req, res) => {
  res.set({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
      "connect-src 'self'; base-uri 'none'; form-action 'none'"
  });

  res.sendFile(path.join(__dirname, 'dashboard.html'), err => {
    if (err && !res.headersSent) {
      res.status(404).send('dashboard.html not found next to iptv-bridge.js');
    }
  });
});

app.get('/api/status', (req, res) => {
  res.set('Cache-Control', 'no-store');

  res.json({
    now: Date.now(),
    bridge: {
      startedAt,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      node: process.version,
      monitorEnabled: MONITOR_ENABLED,
      stats
    },
    ...monitor.snapshot()
  });
});

// Start a full check of every channel in the background.
app.post('/api/check-now', (req, res) => {
  if (!MONITOR_ENABLED) {
    return res.status(503).json({ error: 'The monitor is disabled.' });
  }

  if (Date.now() - lastManualCheck < 30 * 1000) {
    return res.status(429).json({ error: 'Please wait a few seconds before checking again.' });
  }

  lastManualCheck = Date.now();

  if (!monitor.triggerCycle()) {
    return res.status(409).json({ error: 'A check is already running.' });
  }

  res.status(202).json({ started: true });
});

// Re-check one channel and wait for the result.
app.post('/api/check/:id', async (req, res) => {
  if (!MONITOR_ENABLED) {
    return res.status(503).json({ error: 'The monitor is disabled.' });
  }

  const id = req.params.id;

  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return res.status(400).json({ error: 'Invalid channel ID.' });
  }

  try {
    const found = await monitor.checkOne(id);

    if (!found) return res.status(404).json({ error: 'Unknown channel.' });

    res.json({ ok: true });
  } catch (err) {
    console.error('Manual check error:', err.message);
    res.status(500).json({ error: 'Check failed.' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`IPTV bridge running on port ${PORT}`);
  console.log(`Playlist:  http://YOUR-PC-IP:${PORT}/playlist.m3u`);
  console.log(`Dashboard: http://YOUR-PC-IP:${PORT}/dashboard`);

  if (MONITOR_ENABLED) monitor.start();
});
