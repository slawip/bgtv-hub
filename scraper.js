'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://www.seirsanduk.us';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
  'Referer': BASE_URL + '/',
};

const LOCAL_IMG_DIR = path.join(__dirname, 'public', 'images', 'tvlogo');
const LOCAL_IMG_BASE = 'http://__host__/images/tvlogo';

const CACHE_FILE = path.join(__dirname, 'catalog-cache.json');
const CACHE_TTL = 60 * 60 * 1000;
// When a refresh fails and an old catalogue exists, wait this long before
// trying the source again instead of retrying on every request.
const CACHE_RETRY_DELAY = 5 * 60 * 1000;

// The source site has served one placeholder stream on every channel page.
// If the same host+path comes back for several different channels it cannot
// be right for all of them, so it is treated as a placeholder and refused
// (better an error than the wrong channel). Detected placeholders are saved so
// a restart does not forget them.
const SAME_STREAM_LIMIT = 3;
const PLACEHOLDER_FILE =
  process.env.PLACEHOLDER_FILE || path.join(__dirname, 'placeholder-streams.json');
const streamOwners = new Map(); // host+path -> Set of channel ids
const placeholderStreams = new Set();

function loadPlaceholders() {
  try {
    const list = JSON.parse(fs.readFileSync(PLACEHOLDER_FILE, 'utf8'));

    if (Array.isArray(list)) {
      for (const key of list) {
        if (typeof key === 'string') placeholderStreams.add(key);
      }
    }

    if (placeholderStreams.size) {
      console.log(`Loaded ${placeholderStreams.size} known placeholder stream(s).`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Placeholder list read error:', err.message);
  }
}

function savePlaceholders() {
  try {
    fs.writeFileSync(PLACEHOLDER_FILE, JSON.stringify([...placeholderStreams]));
  } catch (err) {
    console.error('Placeholder list write error:', err.message);
  }
}

function streamKey(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase() + parsed.pathname;
  } catch (_) {
    return null;
  }
}

const squash = text => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');

// A stream whose path contains the channel's own name is that channel's
// stream, even if other pages also point at it (the EVROKOM channel itself).
function belongsTo(key, channelId) {
  const name = squash(channelId).replace(/^hd/, '').replace(/hd$/, '');

  return name.length >= 4 && squash(key).includes(name);
}

// True if this URL is a known placeholder and not the channel's own stream.
function isPlaceholderFor(channelId, url) {
  const key = streamKey(url);

  return !!key && placeholderStreams.has(key) && !belongsTo(key, channelId);
}

function acceptStream(channelId, url) {
  const key = streamKey(url);

  if (!key) return null;
  if (belongsTo(key, channelId)) return url;
  if (placeholderStreams.has(key)) return null;

  let owners = streamOwners.get(key);

  if (!owners) {
    owners = new Set();
    streamOwners.set(key, owners);
  }

  owners.add(channelId);

  if (owners.size >= SAME_STREAM_LIMIT) {
    placeholderStreams.add(key);
    savePlaceholders();
    console.warn(
      `The source returned the same stream (${key}) for ${owners.size} different channels; treating it as a placeholder.`
    );
    return null;
  }

  return url;
}

let catalogCache = null;
let cacheTimestamp = 0;
let refreshPromise = null;

function imageUrl(src) {
  if (!src) return null;

  const filename = path.basename(src);

  if (fs.existsSync(path.join(LOCAL_IMG_DIR, filename))) {
    return `${LOCAL_IMG_BASE}/${filename}`;
  }

  return src.startsWith('http')
    ? src
    : `${BASE_URL}/${src.replace(/^\//, '')}`;
}

function loadDiskCache() {
  try {
    const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));

    if (!Array.isArray(data.channels) || data.channels.length === 0) {
      return false;
    }

    catalogCache = data.channels;
    cacheTimestamp = Number(data.timestamp) || 0;

    console.log(`Loaded ${catalogCache.length} cached channels from disk.`);
    return true;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('Catalogue cache read error:', err.message);
    }

    return false;
  }
}

function saveDiskCache(channels) {
  const tempFile = `${CACHE_FILE}.tmp`;

  try {
    fs.writeFileSync(tempFile, JSON.stringify({
      timestamp: Date.now(),
      channels,
    }));

    fs.renameSync(tempFile, CACHE_FILE);
  } catch (err) {
    console.error('Catalogue cache write error:', err.message);

    try {
      fs.unlinkSync(tempFile);
    } catch (_) {}
  }
}

async function refreshCatalog() {
  const resp = await axios.get(BASE_URL + '/', {
    headers: HEADERS,
    timeout: 15000,
  });

  const $ = cheerio.load(resp.data);
  const channels = [];
  const seen = new Set();
  const sourceHost = new URL(BASE_URL).hostname;

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || '';
    let pageUrl;

    try {
      pageUrl = new URL(href, BASE_URL);
    } catch (_) {
      return;
    }

    if (
      pageUrl.hostname !== sourceHost &&
      pageUrl.hostname !== "www.seirsanduk.us"
    ) return;

    const slugMatch = pageUrl.pathname.match(/^\/([^/]+)-online\/?$/i);
    if (!slugMatch) return;

    const channelId = decodeURIComponent(slugMatch[1]);
    if (!channelId) return;

    const id = 'bgtv_' + channelId;
    if (seen.has(id)) return;
    seen.add(id);

    const img = $(el).find('img').first();
    const thumb = img.attr('src') || img.attr('data-src') || '';
    const poster = imageUrl(thumb);

    const name =
      $(el).text().replace(/\s+/g, ' ').trim() ||
      img.attr('alt') ||
      channelId.replace(/-/g, ' ');

    channels.push({
      id,
      type: 'tv',
      name,
      poster,
      posterShape: 'square',
      background: poster,
      logo: poster,
    });
  });

  if (channels.length === 0) {
    throw new Error('New source returned an empty channel catalogue.');
  }

  catalogCache = channels;
  cacheTimestamp = Date.now();
  saveDiskCache(channels);

  console.log(`Catalogue refreshed: ${channels.length} channels.`);
  return channels;
}

async function getCatalog() {
  if (!catalogCache) {
    loadDiskCache();
  }

  const cacheIsFresh =
    catalogCache &&
    Date.now() - cacheTimestamp < CACHE_TTL;

  if (cacheIsFresh) {
    return catalogCache;
  }

  if (!refreshPromise) {
    refreshPromise = refreshCatalog()
      .catch(err => {
        console.error('Catalogue refresh failed:', err.message);

        if (catalogCache && catalogCache.length > 0) {
          console.log('Serving previous cached catalogue.');

          // Back off: the cache counts as fresh for CACHE_RETRY_DELAY.
          cacheTimestamp = Date.now() - CACHE_TTL + CACHE_RETRY_DELAY;

          return catalogCache;
        }

        throw err;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }

  return refreshPromise;
}

async function getChannelById(id) {
  const channels = await getCatalog();
  return channels.find(channel => channel.id === id) || null;
}


let sourcePageMap = null;
let sourcePageMapTimestamp = 0;
let sourcePageMapPromise = null;

function normalizePageSlug(value) {
  return String(value)
    .toLowerCase()
    .replace(/^bgtv_/, '')
    .replace(/^hd-/, '')
    .replace(/-hd$/, '');
}

async function getSourcePageMap() {
  if (
    sourcePageMap &&
    Date.now() - sourcePageMapTimestamp < 15 * 60 * 1000
  ) {
    return sourcePageMap;
  }

  if (sourcePageMapPromise) return sourcePageMapPromise;

  sourcePageMapPromise = (async () => {
    const { data } = await axios.get(BASE_URL + '/', {
      headers: HEADERS,
      timeout: 15000,
    });

    const $ = cheerio.load(data);
    const map = new Map();

    $('li[id] a[href]').each((_, el) => {
      const id = $(el).closest('li').attr('id');
      const href = $(el).attr('href') || '';

      try {
        const page = new URL(href, BASE_URL);
        const match = page.pathname.match(/^\/([^/]+)-online\/?$/i);

        if (
          page.hostname !== new URL(BASE_URL).hostname ||
          !match
        ) return;

        const slug = decodeURIComponent(match[1]);

        if (id) map.set(id.toLowerCase(), slug);
        map.set(slug.toLowerCase(), slug);

        const normalizedId = id ? normalizePageSlug(id) : null;
        const normalizedSlug = normalizePageSlug(slug);

        if (normalizedId && !map.has(normalizedId)) {
          map.set(normalizedId, slug);
        }

        if (!map.has(normalizedSlug)) {
          map.set(normalizedSlug, slug);
        }
      } catch (_) {}
    });

    if (map.size === 0) {
      throw new Error('No channel pages found in source navigation.');
    }

    sourcePageMap = map;
    sourcePageMapTimestamp = Date.now();

    console.log(`Loaded ${map.size} source navigation entries.`);
    return map;
  })();

  try {
    return await sourcePageMapPromise;
  } finally {
    sourcePageMapPromise = null;
  }
}

async function getStream(channelId) {
  let pageSlug;

  try {
    const map = await getSourcePageMap();
    pageSlug =
      map.get(channelId.toLowerCase()) ||
      map.get(normalizePageSlug(channelId));
  } catch (err) {
    console.warn(`Source navigation lookup failed: ${err.message}`);
  }

  if (!pageSlug) {
    pageSlug = normalizePageSlug(channelId);
    console.warn(`Using legacy page slug for ${channelId}: ${pageSlug}`);
  }

  const url = `${BASE_URL}/${encodeURIComponent(pageSlug)}-online`;

  const resp = await axios.get(url, {
    headers: HEADERS,
    timeout: 15000,
  });

  const html = typeof resp.data === 'string' ? resp.data : '';
  const normalizedHtml = html
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');

  const match = normalizedHtml.match(
    /\bfile\s*:\s*(['"])(https?:\/\/[^'"]+?\.m3u8[^'"]*)\1/i
  );
  if (match) return acceptStream(normalizePageSlug(channelId), match[2]);

  const fallback = normalizedHtml.match(
    /https?:\/\/[^"'\\\s]+\.m3u8[^"'\\\s]*/i
  );
  if (fallback) return acceptStream(normalizePageSlug(channelId), fallback[0]);

  console.warn(`No HLS URL found on source page for ${channelId}.`);
  return null;
}

loadDiskCache();
loadPlaceholders();

module.exports = {
  getCatalog,
  getChannelById,
  getStream,
  isPlaceholderFor,
};
