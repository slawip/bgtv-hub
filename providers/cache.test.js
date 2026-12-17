'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { StreamCache } = require('./cache');

function createFixture() {
  let now = 1000;

  const manager = {
    getProviders: () => [
      { id: 'primary', priority: 1 },
      { id: 'fallback1', priority: 2 },
      { id: 'fallback2', priority: 3 }
    ]
  };

  return {
    cache: new StreamCache(manager, () => now),
    setNow(value) {
      now = value;
    }
  };
}

function entry(providerId, expires = 5000) {
  return { providerId, url: `https://${providerId}.example/live.m3u8`, expires };
}

test('stores independent entries for the same channel', () => {
  const { cache } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.set('bnt-1', 'fallback1', entry('fallback1'), { activate: false });

  assert.equal(cache.get('bnt-1', 'primary').providerId, 'primary');
  assert.equal(cache.get('bnt-1', 'fallback1').providerId, 'fallback1');
  assert.equal(cache.getActiveProvider('bnt-1'), 'primary');
});

test('refreshing an inactive provider does not change active provider', () => {
  const { cache } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.set('bnt-1', 'fallback1', entry('fallback1'), { activate: false });
  cache.set('bnt-1', 'fallback1', entry('fallback1', 9000), { activate: false });

  assert.equal(cache.getActiveProvider('bnt-1'), 'primary');
  assert.equal(cache.get('bnt-1', 'fallback1').expires, 9000);
});

test('deleting active provider selects highest-priority valid alternative', () => {
  const { cache } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.set('bnt-1', 'fallback2', entry('fallback2'), { activate: false });
  cache.set('bnt-1', 'fallback1', entry('fallback1'), { activate: false });

  assert.equal(cache.delete('bnt-1', 'primary'), true);
  assert.equal(cache.getActiveProvider('bnt-1'), 'fallback1');
});

test('expired alternatives are not selected', () => {
  const { cache, setNow } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.set('bnt-1', 'fallback1', entry('fallback1', 999), { activate: false });
  cache.set('bnt-1', 'fallback2', entry('fallback2', 5000), { activate: false });

  setNow(1000);
  cache.delete('bnt-1', 'primary');

  assert.equal(cache.getActiveProvider('bnt-1'), 'fallback2');
});

test('deleting inactive provider does not change active provider', () => {
  const { cache } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.set('bnt-1', 'fallback1', entry('fallback1'), { activate: false });

  cache.delete('bnt-1', 'fallback1');

  assert.equal(cache.getActiveProvider('bnt-1'), 'primary');
  assert.equal(cache.get('bnt-1', 'fallback1'), null);
});

test('deleting final entry clears channel and active provider', () => {
  const { cache } = createFixture();

  cache.set('bnt-1', 'primary', entry('primary'));
  cache.delete('bnt-1', 'primary');

  assert.equal(cache.get('bnt-1'), null);
  assert.equal(cache.getActiveProvider('bnt-1'), null);
});
