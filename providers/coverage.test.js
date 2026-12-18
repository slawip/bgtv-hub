'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeProviderCoverage } = require('./coverage');

test('counts configured provider coverage and fallback availability', () => {
  const channels = [
    { id: 'a' },
    { id: 'b' },
    { id: 'c' }
  ];

  const providers = [
    { id: 'primary', priority: 1 },
    { id: 'fallback-a', priority: 2, supports: channel => channel.id === 'a' },
    { id: 'fallback-b', priority: 3, supports: channel => channel.id === 'b' }
  ];

  const result = summarizeProviderCoverage(channels, providers, {});

  assert.equal(result.totalChannels, 3);
  assert.equal(result.channelsWithFallback, 2);
  assert.equal(result.channelsWithoutFallback, 1);
  assert.deepEqual(result.channelsByProviderCount, { '1': 1, '2': 2 });
  assert.equal(result.providers[0].configuredChannels, 3);
  assert.equal(result.providers[1].configuredChannels, 1);
  assert.equal(result.providers[2].configuredChannels, 1);
});

test('counts verified resolution and playback separately from configuration', () => {
  const channels = [{ id: 'a' }, { id: 'b' }];
  const providers = [
    { id: 'primary', priority: 1 },
    { id: 'fallback', priority: 2, supports: channel => channel.id === 'a' }
  ];

  const health = {
    resolutionHealth: {
      'fallback:a': { successes: 1 },
      'primary:b': { successes: 0 }
    },
    playbackHealth: {
      'primary:b': { successes: 2 }
    }
  };

  const result = summarizeProviderCoverage(channels, providers, health);

  assert.equal(result.verifiedResolutionChannels, 1);
  assert.equal(result.verifiedPlaybackChannels, 1);
  assert.equal(result.providers[1].resolvedChannels, 1);
  assert.equal(result.providers[0].playbackChannels, 1);
});
