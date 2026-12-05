'use strict';

// Background health monitor for the BGTV bridge.
//
// For every channel it does what a player does: resolve the stream, fetch the
// playlist, fetch a segment. It tracks latency, whether the media sequence is
// advancing, and writes status changes to an event log.

const fs = require('fs');
const path = require('path');

const EVENT_LOG = process.env.MONITOR_LOG || path.join(__dirname, 'monitor-events.log');
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_EVENTS = 200;
const HISTORY_LENGTH = 30;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stripPrefix = id => id.replace(/^bgtv_/, '');

// Error text is shown on the dashboard, so never let stream URLs (which carry
// tokens) leak into it.
function sanitize(message) {
  return String(message || 'Unknown error')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .slice(0, 160);
}

function describeError(err) {
  const status = err && err.response && err.response.status;

  if (status) return `HTTP ${status}`;
  if (err && (err.code === 'ECONNABORTED' || /timeout|timed out/i.test(err.message))) {
    return 'Timed out';
  }

  return sanitize(err && err.code ? `${err.code}: ${err.message}` : err && err.message);
}

// Read a media or master playlist.
function parsePlaylist(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map(line => line.trim());
  const variants = [];
  const segments = [];
  const variantUriLines = new Set();
  let sequence = null;
  let targetDuration = null;

  const resolve = value => {
    try {
      return new URL(value, baseUrl).href;
    } catch (_) {
      return null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      sequence = Number(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const bandwidth = Number((line.match(/\bBANDWIDTH=(\d+)/i) || [])[1] || 0);
      let j = i + 1;

      while (j < lines.length && !lines[j]) j++;

      if (j < lines.length && !lines[j].startsWith('#')) {
        const url = resolve(lines[j]);

        if (url) variants.push({ bandwidth, url });
        variantUriLines.add(j);
      }
    } else if (line && !line.startsWith('#') && !variantUriLines.has(i)) {
      const url = resolve(line);

      if (url) segments.push(url);
    }
  }

  return { sequence, targetDuration, variants, segments };
}

function createMonitor({
  getCatalog,
  fetchChannelPlaylist,
  safeAxiosGet,
  intervalMs = 5 * 60 * 1000,
  concurrency = 3,
  slowMs = 4000,
  staggerMs = 300
}) {
  const channels = new Map();
  const events = [];
  let timer = null;
  let cycleRunning = false;
  let lastCycleStart = 0;
  let lastCycleEnd = 0;
  let nextCycleAt = 0;
  let sourceDown = false;
  let cycleStats = { checked: 0, sourceNetworkErrors: 0, sourceFailures: 0 };

  // ---- event log ---------------------------------------------------------

  function loadEvents() {
    try {
      const lines = fs.readFileSync(EVENT_LOG, 'utf8').trim().split('\n').slice(-MAX_EVENTS);

      for (const line of lines) {
        try {
          events.push(JSON.parse(line));
        } catch (_) {}
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Monitor log read error:', err.message);
    }
  }

  function logEvent(level, message, channel = null) {
    const event = { t: Date.now(), level, message, channel };

    events.push(event);
    if (events.length > MAX_EVENTS) events.shift();

    console.log(`[monitor] ${level.toUpperCase()} ${message}`);

    try {
      if (fs.existsSync(EVENT_LOG) && fs.statSync(EVENT_LOG).size > MAX_LOG_BYTES) {
        fs.renameSync(EVENT_LOG, `${EVENT_LOG}.old`);
      }

      fs.appendFileSync(EVENT_LOG, JSON.stringify(event) + '\n');
    } catch (err) {
      console.error('Monitor log write error:', err.message);
    }
  }

  // ---- checks ------------------------------------------------------------

  function getState(id, name) {
    let state = channels.get(id);

    if (!state) {
      state = {
        id,
        name,
        status: 'unknown',
        latencyMs: null,
        lastCheck: null,
        lastOk: null,
        lastError: null,
        stage: null,
        seq: null,
        seqChangedAt: 0,
        failStreak: 0,
        history: [],
        downSuppressed: false
      };
      channels.set(id, state);
    }

    state.name = name;
    return state;
  }

  // Fetch the start of a segment and make sure it looks like media.
  async function probeSegment(url) {
    const response = await safeAxiosGet(url, { responseType: 'stream', timeout: 15000 });

    try {
      const first = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Segment read timed out')), 10000);

        response.data.once('data', chunk => {
          clearTimeout(timeout);
          resolve(chunk);
        });
        response.data.once('error', err => {
          clearTimeout(timeout);
          reject(err);
        });
        response.data.once('end', () => {
          clearTimeout(timeout);
          resolve(Buffer.alloc(0));
        });
      });

      const contentType = String(response.headers['content-type'] || '').toLowerCase();

      if (!first.length) throw new Error('Segment is empty');

      if (contentType.includes('text/html') || contentType.includes('json')) {
        throw new Error('Segment is not media');
      }

      if (/\.ts(\?|$)/i.test(url) && first[0] !== 0x47) {
        throw new Error('Segment is not valid MPEG-TS');
      }
    } finally {
      response.data.destroy();
    }
  }

  async function runCheck(channel) {
    const id = stripPrefix(channel.id);
    const state = getState(id, channel.name);
    const started = Date.now();
    let stage = 'source';
    let result;

    try {
      let response = await fetchChannelPlaylist(id);

      if (!response) throw new Error('No stream URL found');

      stage = 'playlist';
      let parsed = parsePlaylist(response.data, response.finalUrl);

      if (parsed.variants.length) {
        const best = parsed.variants.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a));

        response = await safeAxiosGet(best.url, {
          responseType: 'text',
          transformResponse: [data => data],
          timeout: 15000
        });
        parsed = parsePlaylist(response.data, response.finalUrl);
      }

      if (!parsed.segments.length) throw new Error('Playlist has no segments');

      stage = 'segment';
      // The newest segment may still be being written; probe the one before it.
      await probeSegment(parsed.segments[Math.max(0, parsed.segments.length - 2)]);

      result = {
        ok: true,
        latencyMs: Date.now() - started,
        seq: parsed.sequence,
        target: parsed.targetDuration
      };
    } catch (err) {
      // Failures talking to the TV website itself are "source" failures.
      if (err && err.config && /seirsanduk\.online/i.test(String(err.config.url || ''))) {
        stage = 'source';
      }

      result = {
        ok: false,
        stage,
        error: describeError(err),
        // Only a genuine network error counts as "unreachable"; our own
        // "No stream URL found" means the site answered but had no usable stream.
        networkSource:
          stage === 'source' && !(err && err.response) && !!(err && (err.code || err.isAxiosError)),
        latencyMs: Date.now() - started
      };
    }

    cycleStats.checked++;
    if (result.networkSource) cycleStats.sourceNetworkErrors++;
    if (result.stage === 'source' && !result.ok) cycleStats.sourceFailures++;

    applyResult(state, result);
  }

  function applyResult(state, result) {
    const now = Date.now();
    const previous = state.status;
    let status;

    state.lastCheck = now;
    state.latencyMs = result.latencyMs;

    if (result.ok) {
      state.failStreak = 0;
      state.lastOk = now;
      state.lastError = null;
      state.stage = null;
      status = result.latencyMs > slowMs ? 'slow' : 'up';

      if (result.seq != null && !Number.isNaN(result.seq)) {
        if (state.seq != null) {
          if (result.seq < state.seq) {
            logEvent(
              'warn',
              `${state.name}: media sequence went backwards (${state.seq} -> ${result.seq}); the upstream may be switching servers`,
              state.id
            );
          } else if (
            result.seq === state.seq &&
            now - state.seqChangedAt > Math.max(30000, (result.target || 6) * 3000)
          ) {
            status = 'stalled';
          }
        }

        if (state.seq == null || result.seq !== state.seq) state.seqChangedAt = now;
        state.seq = result.seq;
      }
    } else {
      state.failStreak++;
      state.lastError = result.error;
      state.stage = result.stage;
      status = state.failStreak >= 2 ? 'down' : 'failing';
    }

    state.status = status;

    const code = { up: 'u', slow: 's', stalled: 't', failing: 'd', down: 'd' }[status];

    state.history.push(code);
    if (state.history.length > HISTORY_LENGTH) state.history.shift();

    if (status === previous) return;

    const good = value => value === 'up' || value === 'slow';

    if (status === 'down') {
      // During a source outage every channel goes down; the single
      // "source unreachable" event is enough.
      state.downSuppressed = sourceDown && state.stage === 'source';

      if (!state.downSuppressed) {
        logEvent('error', `${state.name} is DOWN (${state.lastError})`, state.id);
      }
    } else if (status === 'stalled') {
      logEvent('warn', `${state.name} is stalled: the sequence is not advancing`, state.id);
    } else if (good(status) && (previous === 'down' || previous === 'stalled')) {
      if (!state.downSuppressed) logEvent('info', `${state.name} recovered`, state.id);
      state.downSuppressed = false;
    }
  }

  // ---- scheduling --------------------------------------------------------

  function evaluateSource() {
    const half = cycleStats.checked / 2;
    const unreachable = cycleStats.checked > 0 && cycleStats.sourceNetworkErrors > half;
    const broken = cycleStats.checked > 0 && cycleStats.sourceFailures > half;
    const problem = unreachable || broken;

    if (problem && !sourceDown) {
      sourceDown = true;
      logEvent(
        'error',
        unreachable
          ? 'Source website is unreachable: most channels could not be resolved'
          : 'Most channels cannot be resolved: the source website may have changed its pages'
      );
    } else if (!problem && sourceDown) {
      sourceDown = false;
      logEvent('info', 'Channels can be resolved from the source website again');
    }
  }

  function schedule() {
    clearTimeout(timer);
    nextCycleAt = Date.now() + intervalMs;
    timer = setTimeout(() => runCycle(), intervalMs);
    if (timer.unref) timer.unref();
  }

  async function runCycle() {
    if (cycleRunning) return false;

    cycleRunning = true;
    lastCycleStart = Date.now();
    cycleStats = { checked: 0, sourceNetworkErrors: 0, sourceFailures: 0 };

    try {
      const list = await getCatalog();
      const ids = new Set(list.map(channel => stripPrefix(channel.id)));

      for (const id of [...channels.keys()]) {
        if (!ids.has(id)) channels.delete(id);
      }

      for (const channel of list) getState(stripPrefix(channel.id), channel.name);

      const queue = list.slice();

      const worker = async () => {
        while (queue.length) {
          const channel = queue.shift();

          try {
            await runCheck(channel);
          } catch (err) {
            console.error('Monitor check error:', err.message);
          }

          await sleep(staggerMs);
        }
      };

      await Promise.all(Array.from({ length: concurrency }, worker));
      evaluateSource();
    } catch (err) {
      logEvent('error', `Monitor cycle failed: ${sanitize(err.message)}`);
    } finally {
      cycleRunning = false;
      lastCycleEnd = Date.now();
      schedule();
    }

    return true;
  }

  // ---- public API --------------------------------------------------------

  function start() {
    loadEvents();
    logEvent('info', 'Monitor started');

    timer = setTimeout(() => runCycle(), 5000);
    if (timer.unref) timer.unref();
    nextCycleAt = Date.now() + 5000;
  }

  function stop() {
    clearTimeout(timer);
  }

  // Start a full cycle in the background. Returns false if one is running.
  function triggerCycle() {
    if (cycleRunning) return false;

    runCycle();
    return true;
  }

  // Re-check a single channel and wait for the result. Returns false if the
  // channel is not in the catalogue.
  async function checkOne(id) {
    const list = await getCatalog();
    const channel = list.find(item => stripPrefix(item.id) === id);

    if (!channel) return false;

    await runCheck(channel);
    return true;
  }

  function snapshot() {
    const list = [...channels.values()].map(state => ({
      id: state.id,
      name: state.name,
      status: state.status,
      latencyMs: state.latencyMs,
      lastCheck: state.lastCheck,
      lastOk: state.lastOk,
      lastError: state.lastError,
      stage: state.stage,
      seq: state.seq,
      failStreak: state.failStreak,
      history: state.history.join('')
    }));

    const summary = { total: list.length, up: 0, slow: 0, stalled: 0, failing: 0, down: 0, unknown: 0 };

    for (const item of list) summary[item.status]++;

    return {
      summary,
      sourceDown,
      cycle: {
        running: cycleRunning,
        lastStart: lastCycleStart || null,
        lastEnd: lastCycleEnd || null,
        nextAt: nextCycleAt || null,
        intervalMs
      },
      channels: list,
      events: events.slice().reverse().slice(0, 100)
    };
  }

  return { start, stop, triggerCycle, checkOne, snapshot, runCycle };
}

module.exports = { createMonitor, parsePlaylist, describeError, sanitize };
