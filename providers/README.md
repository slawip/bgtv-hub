# Stream Providers

Provider adapters implement:

- `id`: Stable provider identifier.
- `name`: Human-readable provider name.
- `priority`: Lower number means higher priority.
- `resolve(channel, context)`: Return a fresh authorized HLS URL and
  provider-specific request headers, or null when unavailable.

## Health tracking

Health is tracked independently for each provider and channel.

- Resolution health: whether the provider can supply a valid stream URL.
- Playback health: whether playlist and media delivery succeed.
- Failures trigger an exponential cooldown, capped by the manager configuration.
- Providers are retried automatically after cooldown expires.
- Successful resolution and playback reset their respective failure histories.

## Requirements

- Never persist temporary signed URLs.
- Never bypass authentication, access controls, or anti-bot challenges.
- Preserve provider-specific Origin and Referer headers.
- Use the existing bridge's safe HTTP transport for outbound requests.
- A failed channel must not mark every channel from that provider as down.
- Do not switch CDN hosts mid-playback without considering HLS sequence alignment.
