'use strict';

const cheerio = require('cheerio');

const BASE_URL = 'https://iptv-bg.com/';
const CHANNELS = {
  'bgtv_bnt-1-hd': 'bnt-1-online/',

  'bgtv_nova-tv-hd': 'nova-tv-online/',
  'bgtv_btv-hd': 'btv/',
  'bgtv_btv-action-hd': 'btv-action/'
};

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

const HEADERS = {
  'User-Agent': USER_AGENT,
  'Referer': BASE_URL
};

function isAllowedPage(url) {
  const parsed = new URL(url);

  return (
    parsed.protocol === 'https:' &&
    (parsed.hostname === 'iptv-bg.com' ||
      parsed.hostname === 'www.iptv-bg.com')
  );
}

function extractPlayer(html, pageUrl) {
  const $ = cheerio.load(html);
  const candidates = [];

  $('iframe[src]').each((_, element) => {
    try {
      const url = new URL($(element).attr('src'), pageUrl);

      if (
        isAllowedPage(url.href) &&
        url.pathname.startsWith('/iptv/')
      ) {
        candidates.push(url.href);
      }
    } catch (_) {}
  });

  if (!candidates.length) {
    throw new Error('No supported IPTV-BG player frame found.');
  }

  return candidates[0];
}

function extractStream(html, pageUrl) {
  const $ = cheerio.load(html);
  const candidates = new Set();

  $('source[src], video[src]').each((_, element) => {
    const src = $(element).attr('src');
    if (src) candidates.add(src);
  });

  const pattern = /["']([^"']+\.m3u8(?:\?[^"']*)?)["']/gi;
  let match;

  while ((match = pattern.exec(html)) !== null) {
    candidates.add(match[1]);
  }

  for (const candidate of candidates) {
    try {
      const url = new URL(candidate.replace(/&amp;/g, '&'), pageUrl);

      if (
        ['http:', 'https:'].includes(url.protocol) &&
        /\.m3u8$/i.test(url.pathname)
      ) {
        return url.href;
      }
    } catch (_) {}
  }

  throw new Error('No directly exposed HLS stream found in IPTV-BG player.');
}

async function fetchPage(url, request) {
  if (!isAllowedPage(url)) {
    throw new Error('Refusing an unapproved IPTV-BG page host.');
  }

  if (typeof request !== 'function') {
    throw new Error('Bridge safe HTTP transport was not provided.');
  }

  const response = await request(url, {
    headers: HEADERS,
    timeout: 15000,
    responseType: 'text'
  });

  return String(response.data || '');
}

module.exports = {
  id: 'iptvbg',
  name: 'IPTV-BG',
  priority: 3,

  supports(channel) {
    return Boolean(channel && CHANNELS[channel.id]);
  },

  async resolve(channel, context = {}) {
    if (!channel || !channel.id) {
      throw new Error('Missing channel ID.');
    }

    const page = CHANNELS[channel.id];
    if (!page) return null;

    const request = context.request;
    const pageUrl = new URL(page, BASE_URL).href;
    const pageHtml = await fetchPage(pageUrl, request);

    const playerUrl = extractPlayer(pageHtml, pageUrl);
    const playerHtml = await fetchPage(playerUrl, request);
    const streamUrl = extractStream(playerHtml, playerUrl);

    return {
      url: streamUrl,
      headers: {
        ...HEADERS,
        Referer: playerUrl
      }
    };
  },

  _extractPlayer: extractPlayer,
  _extractStream: extractStream
};
