'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createBridge } = require('../iptv-bridge');

test('play route fails over to the next provider and pins its playlist URLs', async t => {
  const calls = [];

  const primary = {
    id: 'primary',
    name: 'Primary',
    priority: 1,

    async resolve() {
      calls.push('resolve:primary');

      return {
        url: 'https://primary.example/live.m3u8'
      };
    }
  };

  const fallback = {
    id: 'fallback',
    name: 'Fallback',
    priority: 2,

    async resolve() {
      calls.push('resolve:fallback');

      return {
        url: 'https://fallback.example/live.m3u8'
      };
    }
  };

  const request = async url => {
    const hostname = new URL(url).hostname;
    calls.push(`request:${hostname}`);

    if (hostname === 'primary.example') {
      const error = new Error('Primary upstream unavailable.');
      error.response = { status: 503 };
      throw error;
    }

    return {
      data: [
        '#EXTM3U',
        '#EXT-X-TARGETDURATION:6',
        '#EXTINF:6,',
        'segment.ts',
        '#EXT-X-ENDLIST'
      ].join('\n'),
      finalUrl: url
    };
  };

  const bridge = createBridge({
    providers: [primary, fallback],
    request,
    getCatalog: async () => [
      { id: 'test-channel', type: 'tv', name: 'Test Channel' },
      { id: 'bgtv_suffix-channel-hd', type: 'tv', name: 'Suffix Channel' },
      { id: 'bgtv_viasat-epic-drama-hd', type: 'tv', name: 'VIASAT EPIC DRAMA' }
    ]
  });

  const server = http.createServer(bridge.app);

  t.after(async () => {
    bridge.monitor.stop();

    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const response = await fetch(
    `http://127.0.0.1:${address.port}/play/test-channel`
  );

  const playlist = await response.text();

  assert.equal(response.status, 200);
  assert.match(playlist, /^#EXTM3U/m);
  assert.match(playlist, /\/proxy\/test-channel\?/);
  assert.match(playlist, /provider=fallback/);
  assert.match(playlist, /fallback\.example/);

  assert.deepEqual(
    calls.filter(call => call.startsWith('request:')),
    [
      'request:primary.example',
      'request:fallback.example'
    ]
  );

  assert.equal(calls.filter(call => call === 'resolve:primary').length, 1);
  assert.equal(calls.filter(call => call === 'resolve:fallback').length, 1);

  const hdResponse = await fetch(
    `http://127.0.0.1:${address.port}/play/hd-test-channel`
  );
  const hdPlaylist = await hdResponse.text();

  assert.equal(hdResponse.status, 200);
  assert.match(hdPlaylist, /^#EXTM3U/m);
  assert.match(hdPlaylist, /\/proxy\/test-channel\?/);
  assert.doesNotMatch(hdPlaylist, /\/proxy\/hd-test-channel\?/);

  const suffixResponse = await fetch(
    `http://127.0.0.1:${address.port}/play/suffix-channel`
  );
  const suffixPlaylist = await suffixResponse.text();

  assert.equal(suffixResponse.status, 200);
  assert.match(suffixPlaylist, /^#EXTM3U/m);
  assert.match(suffixPlaylist, /\/proxy\/bgtv_suffix-channel-hd\?/);

  const epicResponse = await fetch(
    `http://127.0.0.1:${address.port}/play/hd-epic-drama-hd`
  );
  const epicPlaylist = await epicResponse.text();

  assert.equal(epicResponse.status, 200);
  assert.match(epicPlaylist, /^#EXTM3U/m);
  assert.ok(epicPlaylist.includes('/proxy/bgtv_viasat-epic-drama-hd?'));
});

test('status API exposes provider health and active provider mappings', async t => {
  const provider = {
    id: 'test-provider',
    name: 'Test Provider',
    priority: 1,
    async resolve() {
      return { url: 'https://test.example/live.m3u8' };
    }
  };

  const fallback = {
    id: 'test-fallback',
    name: 'Test Fallback',
    priority: 2,
    supports: channel => channel.id === 'channel-a',
    async resolve() {
      return { url: 'https://fallback.example/live.m3u8' };
    }
  };

  const bridge = createBridge({
    providers: [provider, fallback],
    getCatalog: async () => [
      { id: 'channel-a', name: 'Channel A' },
      { id: 'channel-b', name: 'Channel B' }
    ]
  });

  const server = http.createServer(bridge.app);

  t.after(async () => {
    bridge.monitor.stop();

    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/status`
  );

  assert.equal(response.status, 200);

  const data = await response.json();

  assert.equal(data.providers.providers.length, 2);
  assert.equal(data.providers.providers[0].id, 'test-provider');
  assert.equal(data.providerCoverage.totalChannels, 2);
  assert.equal(data.providerCoverage.channelsWithFallback, 1);
  assert.equal(data.providerCoverage.channelsWithoutFallback, 1);
  assert.equal(data.providerCoverage.verifiedResolutionChannels, 0);
  assert.equal(data.providerCoverage.verifiedPlaybackChannels, 0);
  assert.deepEqual(data.activeProviders, {});
  assert.ok(data.bridge);
});
