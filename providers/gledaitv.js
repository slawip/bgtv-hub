'use strict';

const cheerio = require('cheerio');

const BASE_URL = 'https://www.gledaitv.fan/';

const CHANNELS = {
  'bgtv_bnt-1-hd': 'bnt-1-live-tv.html',
  'bgtv_bnt-3-hd': 'bnt-3-hd-live-tv.html',
  'bgtv_nova-tv-hd': 'nova-live-tv.html',
  'bgtv_btv-hd': 'btv-live-tv.html',
  'bgtv_btv-cinema-hd': 'btv-cinema-live-tv.html',
  'bgtv_btv-comedy-hd': 'btv-comedy-hd-live-tv.html',
  'bgtv_kino-nova-hd': 'kino-nova-hd-live-tv.html'
};

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

const HEADERS = {
  'User-Agent': USER_AGENT,
  'Referer': BASE_URL
};

function isAllowedHost(url) {
  const parsed = new URL(url);

  return (
    parsed.protocol === 'https:' &&
    (
      parsed.hostname === 'gledaitv.fan' ||
      parsed.hostname.endsWith('.gledaitv.fan')
    )
  );
}

function extractIframe(html, pageUrl) {
  const $ = cheerio.load(html);
  const candidates = [];

  $('iframe[src]').each((_, element) => {
    try {
      const url = new URL($(element).attr('src'), pageUrl);

      if (isAllowedHost(url.href) && url.pathname.startsWith('/live/')) {
        candidates.push(url.href);
      }
    } catch (_) {}
  });

  if (!candidates.length) {
    throw new Error('No supported GledaiTV player iframe found.');
  }

  return candidates[0];
}

function extractHls(html, pageUrl) {
  const $ = cheerio.load(html);
  const candidates = new Set();

  $('source[src], video[src]').each((_, element) => {
    const src = $(element).attr('src');
    if (src) candidates.add(src);
  });

  const pattern =
    /["']([^"']+\.m3u8(?:\?[^"']*)?)["']/gi;

  let match;

  while ((match = pattern.exec(html)) !== null) {
    candidates.add(match[1]);
  }

  for (const candidate of candidates) {
    try {
      const url = new URL(candidate, pageUrl);

      if (
        ['http:', 'https:'].includes(url.protocol) &&
        /\.m3u8$/i.test(url.pathname)
      ) {
        return url.href;
      }
    } catch (_) {}
  }

  throw new Error('No directly exposed HLS URL found in GledaiTV player.');
}

async function fetchPage(url, request) {
  if (!isAllowedHost(url)) {
    throw new Error('Refusing an unapproved GledaiTV host.');
  }

  if (typeof request !== 'function') {
    throw new Error('Bridge safe HTTP transport was not provided.');
  }

  const response = await request(url, {
    headers: HEADERS,
    timeout: 15000,
    responseType: 'text'
  });

  const html = String(response.data || '');

  if (
    /cf-chl-|challenge-platform|__cf_chl|cf-browser-verification/i.test(html)
  ) {
    throw new Error('GledaiTV returned a Cloudflare access challenge.');
  }

  return html;
}

module.exports = {
  id: 'gledaitv',
  name: 'GledaiTV',
  priority: 2,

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

    const channelUrl = new URL(page, BASE_URL).href;
    const channelHtml = await fetchPage(channelUrl, request);

    const playerUrl = extractIframe(channelHtml, channelUrl);
    const playerHtml = await fetchPage(playerUrl, request);

    const streamUrl = extractHls(playerHtml, playerUrl);

    return {
      url: streamUrl,
      headers: {
        ...HEADERS,
        Referer: playerUrl
      }
    };
  },

  _extractIframe: extractIframe,
  _extractHls: extractHls
};
