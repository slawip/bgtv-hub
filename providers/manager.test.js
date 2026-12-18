'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderManager } = require('./manager');

function provider(id, priority, resolve) {
  return { id, name: id, priority, resolve };
}

test('providers are ordered by priority', () => {
  const manager = new ProviderManager();

  manager.register(provider('third', 3, async () => null));
  manager.register(provider('first', 1, async () => null));
  manager.register(provider('second', 2, async () => null));

  assert.deepEqual(
    manager.getProviders().map(p => p.id),
    ['first', 'second', 'third']
  );
});

test('falls back when the primary provider fails', async () => {
  const manager = new ProviderManager();

  manager.register(provider('primary', 1, async () => {
    throw new Error('Simulated outage');
  }));

  manager.register(provider('fallback', 2, async () => ({
    url: 'https://example.com/live.m3u8',
    headers: { Referer: 'https://example.com/' }
  })));

  const result = await manager.resolve({ id: 'bgtv_bnt-1-hd' });

  assert.equal(result.providerId, 'fallback');
  assert.equal(result.url, 'https://example.com/live.m3u8');
  assert.equal(result.headers.Referer, 'https://example.com/');

  const health = manager.getChannelHealth('bgtv_bnt-1-hd');
  assert.equal(health.primary.resolution.status, 'down');
  assert.equal(health.fallback.resolution.status, 'up');
});

test('resolution health is tracked independently for each channel', () => {
  const manager = new ProviderManager();

  manager.register(provider('source-a', 1, async () => null));

  manager.recordSuccess('source-a', 'bnt-1', 120);
  manager.recordFailure('source-a', 'bnt-2', 'Unavailable');

  assert.equal(
    manager.getChannelHealth('bnt-1')['source-a'].resolution.status,
    'up'
  );

  assert.equal(
    manager.getChannelHealth('bnt-2')['source-a'].resolution.status,
    'down'
  );
});

test('rejects invalid protocols and tries the next provider', async () => {
  const manager = new ProviderManager();

  manager.register(provider('invalid', 1, async () => ({
    url: 'file:///etc/passwd'
  })));

  manager.register(provider('valid', 2, async () => ({
    url: 'https://example.com/live.m3u8'
  })));

  const result = await manager.resolve({ id: 'bnt-1' });

  assert.equal(result.providerId, 'valid');
  assert.equal(
    manager.getChannelHealth('bnt-1').invalid.resolution.status,
    'down'
  );
});

test('throws with failure details when every provider fails', async () => {
  const manager = new ProviderManager();

  manager.register(provider('source-a', 1, async () => null));
  manager.register(provider('source-b', 2, async () => {
    throw new Error('Connection refused');
  }));

  await assert.rejects(
    manager.resolve({ id: 'bnt-1' }),
    error => {
      assert.match(error.message, /No provider could resolve bnt-1/);
      assert.equal(error.failures.length, 2);
      return true;
    }
  );
});

test('rejects duplicate provider IDs', () => {
  const manager = new ProviderManager();

  manager.register(provider('duplicate', 1, async () => null));

  assert.throws(
    () => manager.register(provider('duplicate', 2, async () => null)),
    /already registered/
  );
});

test('playback health is separate from resolution health', () => {
  const manager = new ProviderManager();

  manager.register(provider('source-a', 1, async () => null));

  manager.recordSuccess('source-a', 'bnt-1', 100);
  manager.recordPlaybackFailure('source-a', 'bnt-1', 'Segment returned 404');

  const health = manager.getChannelHealth('bnt-1')['source-a'];

  assert.equal(health.resolution.status, 'up');
  assert.equal(health.playback.status, 'down');
  assert.equal(health.status, 'up');
});

test('skips a provider during its channel cooldown', async () => {
  let now = 1000;
  let primaryCalls = 0;

  const manager = new ProviderManager({
    now: () => now,
    cooldownMs: 1000
  });

  manager.register(provider('primary', 1, async () => {
    primaryCalls++;
    throw new Error('Unavailable');
  }));

  manager.register(provider('fallback', 2, async () => ({
    url: 'https://example.com/fallback.m3u8'
  })));

  await manager.resolve({ id: 'bnt-1' });
  await manager.resolve({ id: 'bnt-1' });

  assert.equal(primaryCalls, 1);

  now += 1001;
  await manager.resolve({ id: 'bnt-1' });

  assert.equal(primaryCalls, 2);
});

test('playback failures also trigger channel-specific cooldown', async () => {
  let primaryCalls = 0;

  const manager = new ProviderManager({
    cooldownMs: 10000
  });

  manager.register(provider('primary', 1, async () => {
    primaryCalls++;
    return { url: 'https://example.com/primary.m3u8' };
  }));

  manager.register(provider('fallback', 2, async () => ({
    url: 'https://example.com/fallback.m3u8'
  })));

  const first = await manager.resolve({ id: 'bnt-1' });
  assert.equal(first.providerId, 'primary');

  manager.recordPlaybackFailure(
    'primary',
    'bnt-1',
    'Segment delivery failed'
  );

  const second = await manager.resolve({ id: 'bnt-1' });

  assert.equal(second.providerId, 'fallback');
  assert.equal(primaryCalls, 1);
});

test('playback success clears playback cooldown', () => {
  const manager = new ProviderManager({
    cooldownMs: 10000
  });

  manager.register(provider('source-a', 1, async () => null));

  manager.recordPlaybackFailure('source-a', 'bnt-1', 'Failed');

  assert.equal(manager.isCoolingDown('source-a', 'bnt-1'), true);

  manager.recordPlaybackSuccess('source-a', 'bnt-1', 200);

  assert.equal(manager.isCoolingDown('source-a', 'bnt-1'), false);
  assert.equal(
    manager.getChannelHealth('bnt-1')['source-a'].playback.status,
    'up'
  );
});


test('recovers and retries the primary provider after cooldown', async () => {
  let now = 1000;
  let primaryCalls = 0;
  let fallbackCalls = 0;

  const manager = new ProviderManager({
    now: () => now,
    cooldownMs: 1000
  });

  manager.register(provider('primary', 1, async () => {
    primaryCalls++;
    throw new Error('Temporary outage');
  }));

  manager.register(provider('fallback', 2, async () => {
    fallbackCalls++;
    return { url: 'https://example.com/fallback.m3u8' };
  }));

  const first = await manager.resolve({ id: 'test-channel' });
  assert.equal(first.providerId, 'fallback');

  const second = await manager.resolve({ id: 'test-channel' });
  assert.equal(second.providerId, 'fallback');
  assert.equal(primaryCalls, 1);

  now += 1001;

  const third = await manager.resolve({ id: 'test-channel' });
  assert.equal(third.providerId, 'fallback');

  assert.equal(primaryCalls, 2);
  assert.equal(fallbackCalls, 3);

  const health = manager.getChannelHealth('test-channel');
  assert.equal(health.primary.resolution.failures, 2);
  assert.equal(health.fallback.resolution.status, 'up');
});
