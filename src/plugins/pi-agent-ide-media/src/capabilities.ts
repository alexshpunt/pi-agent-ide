/** Route capabilities for media in tool results, keyed by provider x model x API/transport. */
export interface MediaRouteCapabilities {
  readonly images: boolean;
  readonly audio: boolean;
  readonly mixedToolOutput: boolean;
  readonly nativeVideo: boolean;
}

export interface MediaRouteKey {
  readonly provider: string;
  readonly model: string;
  readonly api: string;
}

export interface MediaRouteEntry extends MediaRouteKey {
  readonly capabilities: MediaRouteCapabilities;
}

/**
 * Only routes with recorded evidence belong here. An unknown route promises nothing.
 * The subscription Codex Astra route is one entry; it is not hard-wired into the adapter.
 */
export const MEDIA_ROUTE_ENTRIES: readonly MediaRouteEntry[] = [
  {
    provider: "openai-codex",
    model: "gpt-6.3-astra",
    api: "openai-codex-responses",
    capabilities: {
      images: true,
      audio: true,
      mixedToolOutput: true,
      nativeVideo: false,
    },
  },
];

export interface ModelRouteLike {
  readonly id: string;
  readonly provider: string;
  readonly api: string;
}

export function mediaRouteKey(route: ModelRouteLike): string {
  return `${route.provider}|${route.id}|${route.api}`;
}

export function lookupMediaCapabilities(
  model: ModelRouteLike | undefined,
  entries: readonly MediaRouteEntry[] = MEDIA_ROUTE_ENTRIES,
): MediaRouteCapabilities | undefined {
  if (!model) return undefined;
  const entry = entries.find(
    (candidate) =>
      candidate.provider === model.provider &&
      candidate.model === model.id &&
      candidate.api === model.api,
  );
  return entry?.capabilities;
}

export interface MediaToolSupport {
  readonly listen: boolean;
  readonly watch: boolean;
}

/** Tools are exposed only where their media can actually travel in a tool result. */
export function mediaToolSupport(
  capabilities: MediaRouteCapabilities | undefined,
): MediaToolSupport {
  return {
    listen: Boolean(capabilities?.audio && capabilities.mixedToolOutput),
    watch: Boolean(capabilities?.images && capabilities.mixedToolOutput),
  };
}
