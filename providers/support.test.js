'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderManager } = require('./manager');

test('unsupported providers are skipped without cooldown or failure', async () => {
  const manager = new ProviderManager();

  manager.register({
    id: 'primary',
    priority: 1,
    resolve: async () => null
  });

  manager.register({
    id: 'fallback',
    priority: 2,
    supports: channel => channel.id === 'supported',
    resolve: async () => ({
      url: 'https://example.com/live.m3u8'
    })
  });

  const result = await manager.resolve({ id: 'supported' });

  assert.equal(result.providerId, 'fallback');
  assert.equal(manager.resolutionHealth.has('fallback:supported'), true);
  assert.equal(manager.resolutionHealth.has('primary:supported'), true);
  assert.equal(
    manager.resolutionHealth.get('fallback:supported').status,
    'up'
  );
});

test('unsupported provider is skipped without being marked down', async () => {
  const manager = new ProviderManager();

  manager.register({
    id: 'primary',
    priority: 1,
    supports: () => false,
    resolve: async () => {
      throw new Error('Must not be called');
    }
  });

  manager.register({
    id: 'fallback',
    priority: 2,
    resolve: async () => ({
      url: 'https://example.com/live.m3u8'
    })
  });

  const result = await manager.resolve({ id: 'test-channel' });

  assert.equal(result.providerId, 'fallback');
  assert.equal(manager.resolutionHealth.has('primary:test-channel'), false);
});
