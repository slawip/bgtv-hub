'use strict';

function summarizeProviderCoverage(channels, providers, health) {
  const ordered = [...providers].sort(
    (a, b) => (a.priority ?? 100) - (b.priority ?? 100)
  );

  const channelIds = new Set(channels.map(channel => channel.id));
  const resolutionHealth = health.resolutionHealth || {};
  const playbackHealth = health.playbackHealth || {};

  const successfulChannels = map => {
    const ids = new Set();

    for (const [key, record] of Object.entries(map)) {
      const separator = key.indexOf(':');
      if (separator < 0 || !(record.successes > 0)) continue;

      const id = key.slice(separator + 1);
      if (channelIds.has(id)) ids.add(id);
    }

    return ids;
  };

  const resolved = successfulChannels(resolutionHealth);
  const played = successfulChannels(playbackHealth);

  const providerStats = ordered.map(provider => {
    const configured = channels.filter(channel =>
      typeof provider.supports !== 'function' || provider.supports(channel)
    );

    const resolvedForProvider = configured.filter(channel =>
      (resolutionHealth[`${provider.id}:${channel.id}`]?.successes || 0) > 0
    );

    const playedForProvider = configured.filter(channel =>
      (playbackHealth[`${provider.id}:${channel.id}`]?.successes || 0) > 0
    );

    return {
      id: provider.id,
      name: provider.name || provider.id,
      configuredChannels: configured.length,
      channelIds: configured.map(channel => channel.id),
      resolvedChannels: resolvedForProvider.length,
      playbackChannels: playedForProvider.length
    };
  });

  const counts = {};

  for (const channel of channels) {
    const supportedCount = ordered.filter(provider =>
      typeof provider.supports !== 'function' || provider.supports(channel)
    ).length;

    const key = String(supportedCount);
    counts[key] = (counts[key] || 0) + 1;
  }

  const withFallback = Object.values(counts)
    .reduce((sum, count) => sum + count, 0) -
    (counts['0'] || 0) - (counts['1'] || 0);

  return {
    totalChannels: channels.length,
    channelsWithFallback: withFallback,
    channelsWithoutFallback: channels.length - withFallback,
    channelsByProviderCount: counts,
    providers: providerStats,
    verifiedResolutionChannels: resolved.size,
    verifiedPlaybackChannels: played.size
  };
}

module.exports = { summarizeProviderCoverage };
