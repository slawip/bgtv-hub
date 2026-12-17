'use strict';

class StreamCache {
  constructor(providerManager, now = Date.now) {
    if (!providerManager || typeof providerManager.getProviders !== 'function') {
      throw new TypeError('A valid provider manager is required.');
    }

    this.providerManager = providerManager;
    this.now = now;
    this.streams = new Map();
    this.activeProviders = new Map();
  }

  get(channelId, providerId) {
    const selectedProvider = providerId || this.activeProviders.get(channelId);

    if (!selectedProvider) return null;

    return this.streams.get(channelId)?.get(selectedProvider) || null;
  }

  set(channelId, providerId, entry, { activate = true } = {}) {
    if (!channelId || !providerId || !entry) {
      throw new TypeError('Channel, provider and entry are required.');
    }

    if (!this.streams.has(channelId)) {
      this.streams.set(channelId, new Map());
    }

    this.streams.get(channelId).set(providerId, entry);

    if (activate || !this.activeProviders.has(channelId)) {
      this.activeProviders.set(channelId, providerId);
    }
  }

  delete(channelId, providerId) {
    const selectedProvider = providerId || this.activeProviders.get(channelId);

    if (!selectedProvider) return false;

    const channelStreams = this.streams.get(channelId);
    if (!channelStreams) return false;

    const deleted = channelStreams.delete(selectedProvider);

    if (channelStreams.size === 0) {
      this.streams.delete(channelId);
    }

    if (this.activeProviders.get(channelId) === selectedProvider) {
      const replacement = this.providerManager.getProviders().find(provider => {
        const candidate = this.streams.get(channelId)?.get(provider.id);
        return candidate && candidate.expires > this.now();
      });

      if (replacement) {
        this.activeProviders.set(channelId, replacement.id);
      } else {
        this.activeProviders.delete(channelId);
      }
    }

    return deleted;
  }

  getActiveProvider(channelId) {
    return this.activeProviders.get(channelId) || null;
  }
}

module.exports = { StreamCache };
