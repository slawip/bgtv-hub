'use strict';

const express = require('express');
const path = require('path');
const { addonBuilder } = require('stremio-addon-sdk');
const getRouter = require('stremio-addon-sdk/src/getRouter');
const { getCatalog, getChannelById, getStream } = require('./scraper');

const PORT = process.env.PORT || 7000;

const manifest = {
  id: 'org.custom.bgtv',
  version: '1.0.0',
  name: 'BGTV Hub',
  description: 'Bulgarian live TV with OwnTV IPTV bridge',
  logo: 'http://__host__/images/logo.png',
  types: ['tv'],
  catalogs: [
    { type: 'tv', id: 'bg_tv', name: 'BGTV Hub' }
  ],
  resources: ['catalog', 'meta', 'stream'],
  idPrefixes: ['bgtv_'],
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id }) => {
  if (type !== 'tv' || id !== 'bg_tv') return { metas: [] };
  try {
    const metas = await getCatalog();
    return { metas, cacheMaxAge: 3600 };
  } catch (err) {
    console.error('Catalog error:', err.message);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ type, id }) => {
  if (type !== 'tv' || !id.startsWith('bgtv_')) return { meta: null };
  try {
    const channel = await getChannelById(id);
    if (!channel) return { meta: null };
    return {
      meta: {
        id: channel.id,
        type: 'tv',
        name: channel.name,
        poster: channel.poster,
        posterShape: 'square',
        background: channel.background,
        logo: channel.logo,
        description: `Watch ${channel.name} live.`,
      },
      cacheMaxAge: 3600,
    };
  } catch (err) {
    console.error('Meta error:', err.message);
    return { meta: null };
  }
});

builder.defineStreamHandler(async ({ type, id }) => {
  if (type !== 'tv' || !id.startsWith('bgtv_')) return { streams: [] };
  const channelId = id.slice('bgtv_'.length);
  try {
    const url = await getStream(channelId);
    if (!url) return { streams: [] };
    return {
      streams: [
        {
          title: 'Live Stream',
          url,
          behaviorHints: {
            notWebReady: false,
            headers: {
              'Referer': 'https://www.seirsanduk.online/',
            },
          },
        },
      ],
    };
  } catch (err) {
    console.error('Stream error:', err.message);
    return { streams: [] };
  }
});

const addonInterface = builder.getInterface();
const addonRouter = getRouter(addonInterface);

const app = express();
app.disable('x-powered-by');

// Only accept plausible host names; anything else falls back to localhost so
// a crafted Host header can't inject characters into the JSON we rewrite.
const SAFE_HOST = /^[A-Za-z0-9.\-:\[\]]+$/;

// Rewrite __host__ placeholder in JSON responses to the actual request host.
// The SDK uses res.end() directly, so we intercept there.
// This lets image URLs work correctly from any device (localhost, LAN IP, domain).
app.use((req, res, next) => {
  const rawHost = req.headers.host || '';
  const host = SAFE_HOST.test(rawHost) ? rawHost : `localhost:${PORT}`;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  const proto = forwardedProto === 'https' ? 'https' : 'http';
  const origin = `${proto}://${host}`;
  const _end = res.end.bind(res);
  res.end = (data, encoding, callback) => {
    const ct = res.getHeader('Content-Type') || '';
    if (ct.includes('application/json') && typeof data === 'string' && data.includes('__host__')) {
      data = data.replaceAll('http://__host__', origin);
    }
    _end(data, encoding, callback);
  };
  next();
});

// Landing page at root
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Static assets (images, etc.)
app.use(express.static(path.join(__dirname, 'public')));

// Addon routes (/manifest.json, /catalog/…, /meta/…, /stream/…)
app.use(addonRouter);

app.listen(PORT, () => {
  console.log(`Addon running at http://localhost:${PORT}`);
  console.log(`Manifest: http://localhost:${PORT}/manifest.json`);
});
