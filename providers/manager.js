'use strict';

class ProviderManager {
  constructor(options = {}) {
    this.providers = new Map();
    this.resolutionHealth = new Map();
    this.playbackHealth = new Map();

    this.now = options.now || Date.now;
    this.cooldownMs = options.cooldownMs ?? 30000;
    this.maxCooldownMs = options.maxCooldownMs ?? 300000;
  }

  register(provider) {
    if (
      !provider ||
      !provider.id ||
      typeof provider.resolve !== 'function'
    ) {
      throw new Error('Invalid provider definition.');
    }

    if (this.providers.has(provider.id)) {
      throw new Error(`Provider already registered: ${provider.id}`);
    }

    this.providers.set(provider.id, provider);
  }

  getProviders() {
    return [...this.providers.values()]
      .sort((a, b) => a.priority - b.priority);
  }

  getHealthKey(providerId, channelId) {
    return `${providerId}:${channelId}`;
  }

  updateStageHealth(store, providerId, channelId, success, error, latencyMs) {
    const key = this.getHealthKey(providerId, channelId);
    const previous = store.get(key) || {};
    const timestamp = this.now();

    if (success) {
      store.set(key, {
        status: 'up',
        latencyMs: latencyMs ?? null,
        lastSuccess: timestamp,
        lastFailure: previous.lastFailure || null,
        failures: 0,
        cooldownUntil: null,
        error: null
      });

      return;
    }

    const failures = (previous.failures || 0) + 1;
    const cooldown = Math.min(
      this.cooldownMs * (2 ** (failures - 1)),
      this.maxCooldownMs
    );

    store.set(key, {
      status: 'down',
      latencyMs: null,
      lastSuccess: previous.lastSuccess || null,
      lastFailure: timestamp,
      failures,
      cooldownUntil: timestamp + cooldown,
      error: String(error?.message || error).slice(0, 200)
    });
  }

  recordSuccess(providerId, channelId, latencyMs) {
    this.updateStageHealth(
      this.resolutionHealth,
      providerId,
      channelId,
      true,
      null,
      latencyMs
    );
  }

  recordFailure(providerId, channelId, error) {
    this.updateStageHealth(
      this.resolutionHealth,
      providerId,
      channelId,
      false,
      error
    );
  }

  recordPlaybackSuccess(providerId, channelId, latencyMs) {
    this.updateStageHealth(
      this.playbackHealth,
      providerId,
      channelId,
      true,
      null,
      latencyMs
    );
  }

  recordPlaybackFailure(providerId, channelId, error) {
    this.updateStageHealth(
      this.playbackHealth,
      providerId,
      channelId,
      false,
      error
    );
  }

  getChannelHealth(channelId) {
    const result = {};

    for (const provider of this.getProviders()) {
      const key = this.getHealthKey(provider.id, channelId);

      const resolution = this.resolutionHealth.get(key) || {
        status: 'unknown',
        failures: 0,
        cooldownUntil: null
      };

      const playback = this.playbackHealth.get(key) || {
        status: 'unknown',
        failures: 0,
        cooldownUntil: null
      };

      const cooldowns = [
        resolution.cooldownUntil,
        playback.cooldownUntil
      ].filter(value => value && value > this.now());

      result[provider.id] = {
        // Kept for compatibility: status means resolution status.
        status: resolution.status,
        resolution: { ...resolution },
        playback: { ...playback },
        cooldownUntil: cooldowns.length
          ? Math.max(...cooldowns)
          : null
      };
    }

    return result;
  }

  isCoolingDown(providerId, channelId) {
    const key = this.getHealthKey(providerId, channelId);
    const timestamp = this.now();

    const resolution = this.resolutionHealth.get(key);
    const playback = this.playbackHealth.get(key);

    return [resolution, playback].some(
      health => health?.cooldownUntil > timestamp
    );
  }

  async resolve(channel, context = {}) {
    if (!channel || !channel.id) {
      throw new Error('Missing channel ID.');
    }

    const failures = [];

    for (const provider of this.getProviders()) {
      if (this.isCoolingDown(provider.id, channel.id)) {
        failures.push({
          provider: provider.id,
          skipped: true,
          reason: 'Provider is in cooldown.'
        });

        continue;
      }

      const started = this.now();

      try {
        const result = await provider.resolve(channel, context);

        if (!result || !result.url) {
          throw new Error('Provider returned no stream.');
        }

        const url = new URL(result.url);

        if (!['http:', 'https:'].includes(url.protocol)) {
          throw new Error('Invalid stream protocol.');
        }

        const latencyMs = this.now() - started;
        this.recordSuccess(provider.id, channel.id, latencyMs);

        return {
          providerId: provider.id,
          url: url.href,
          headers: result.headers || {},
          resolvedAt: this.now()
        };
      } catch (error) {
        this.recordFailure(provider.id, channel.id, error);

        failures.push({
          provider: provider.id,
          error: String(error?.message || error).slice(0, 200)
        });
      }
    }

    const error = new Error(
      `No provider could resolve ${channel.id}.`
    );

    error.failures = failures;
    throw error;
  }

  snapshot() {
    return {
      providers: this.getProviders().map(provider => ({
        id: provider.id,
        name: provider.name,
        priority: provider.priority
      })),
      resolutionHealth: Object.fromEntries(this.resolutionHealth),
      playbackHealth: Object.fromEntries(this.playbackHealth)
    };
  }
}

module.exports = { ProviderManager };
