'use strict';

class ProviderManager {
  constructor(options = {}) {
    this.providers = [];

    this.resolutionHealth = new Map();
    this.playbackHealth = new Map();

    this.now = options.now || (() => Date.now());

    this.cooldownMs = options.cooldownMs ?? 30000;
    this.maxCooldownMs = options.maxCooldownMs ?? 300000;
  }

  register(provider) {
    if (!provider || typeof provider.id !== 'string' || !provider.id) {
      throw new Error('Provider must have a valid ID.');
    }

    if (typeof provider.resolve !== 'function') {
      throw new Error(`Provider ${provider.id} must implement resolve().`);
    }

    if (this.providers.some(item => item.id === provider.id)) {
      throw new Error(`Provider already registered: ${provider.id}`);
    }

    this.providers.push(provider);

    return provider;
  }

  getProviders() {
    return [...this.providers].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100)
    );
  }

  getHealthKey(providerId, channelId) {
    return `${providerId}:${channelId}`;
  }

  updateStageHealth(map, providerId, channelId, success, latency, error) {
    const key = this.getHealthKey(providerId, channelId);
    const previous = map.get(key) || {
      status: 'unknown',
      failures: 0,
      successes: 0,
      latency: null,
      lastSuccess: null,
      lastFailure: null,
      cooldownUntil: 0,
      error: null
    };

    const now = this.now();

    if (success) {
      map.set(key, {
        ...previous,
        status: 'up',
        failures: 0,
        successes: previous.successes + 1,
        latency: latency ?? previous.latency,
        lastSuccess: now,
        cooldownUntil: 0,
        error: null
      });

      return;
    }

    const failures = previous.failures + 1;

    const cooldown = Math.min(
      this.cooldownMs * Math.pow(2, failures - 1),
      this.maxCooldownMs
    );

    map.set(key, {
      ...previous,
      status: 'down',
      failures,
      lastFailure: now,
      cooldownUntil: now + cooldown,
      error: String(error?.message || error || 'Unknown error').slice(0, 200)
    });
  }

  recordSuccess(providerId, channelId, latency) {
    this.updateStageHealth(
      this.resolutionHealth,
      providerId,
      channelId,
      true,
      latency
    );
  }

  recordFailure(providerId, channelId, error) {
    this.updateStageHealth(
      this.resolutionHealth,
      providerId,
      channelId,
      false,
      null,
      error
    );
  }

  recordPlaybackSuccess(providerId, channelId, latency) {
    this.updateStageHealth(
      this.playbackHealth,
      providerId,
      channelId,
      true,
      latency
    );
  }

  recordPlaybackFailure(providerId, channelId, error) {
    this.updateStageHealth(
      this.playbackHealth,
      providerId,
      channelId,
      false,
      null,
      error
    );
  }

  isCoolingDown(providerId, channelId) {
    const key = this.getHealthKey(providerId, channelId);
    const now = this.now();

    const resolution = this.resolutionHealth.get(key);
    const playback = this.playbackHealth.get(key);

    return Boolean(
      (resolution && resolution.cooldownUntil > now) ||
      (playback && playback.cooldownUntil > now)
    );
  }

  getChannelHealth(channelId) {
    const result = {};

    for (const provider of this.getProviders()) {
      const key = this.getHealthKey(provider.id, channelId);

      const resolution = this.resolutionHealth.get(key) || {
        status: 'unknown',
        failures: 0,
        successes: 0,
        latency: null,
        lastSuccess: null,
        lastFailure: null,
        cooldownUntil: 0,
        error: null
      };

      const playback = this.playbackHealth.get(key) || {
        status: 'unknown',
        failures: 0,
        successes: 0,
        latency: null,
        lastSuccess: null,
        lastFailure: null,
        cooldownUntil: 0,
        error: null
      };

      result[provider.id] = {
        status: resolution.status,
        resolution: { ...resolution },
        playback: { ...playback },
        cooldownUntil: Math.max(
          resolution.cooldownUntil || 0,
          playback.cooldownUntil || 0
        )
      };
    }

    return result;
  }

  async resolve(channel, context = {}) {
    if (!channel || !channel.id) {
      throw new Error('Missing channel ID.');
    }

    let providers = this.getProviders();

    // Restrict resolution to one provider when requested.
    if (context.providerId) {
      providers = providers.filter(
        provider => provider.id === context.providerId
      );

      if (providers.length === 0) {
        throw new Error(`Unknown provider: ${context.providerId}`);
      }
    }

    const failures = [];

    for (const provider of providers) {
      if (
        typeof provider.supports === 'function' &&
        !provider.supports(channel)
      ) {
        failures.push({
          provider: provider.id,
          skipped: true,
          reason: 'Channel not supported.'
        });
        continue;
      }

      // Forced refreshes bypass cooldown.
      if (
        !context.force &&
        this.isCoolingDown(provider.id, channel.id)
      ) {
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

        this.recordSuccess(
          provider.id,
          channel.id,
          this.now() - started
        );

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
    const serialize = map =>
      Object.fromEntries(
        [...map.entries()].map(([key, value]) => [
          key,
          { ...value }
        ])
      );

    return {
      providers: this.getProviders().map(provider => ({
        id: provider.id,
        name: provider.name || provider.id,
        priority: provider.priority ?? 100
      })),
      resolutionHealth: serialize(this.resolutionHealth),
      playbackHealth: serialize(this.playbackHealth)
    };
  }
}

module.exports = {
  ProviderManager
};
