// @ts-check
// Decisions of the shared server hosts about how many language servers may run on a machine and
// which one stops when memory runs short. Pure functions, so the host and the tests share them.
// Plain JavaScript so the host can run outside Pi's TypeScript loader.

/**
 * What one host tells its peers about the language server it runs.
 * @typedef {object} PeerStatus
 * @property {string} key Identity of the host; breaks ties between equally old servers.
 * @property {string} class Executable name of the server, such as rust-analyzer.
 * @property {string} root Workspace the server was started for.
 * @property {boolean} admitted Whether the host holds one of the limited slots of its class.
 * @property {boolean} running Whether the server is initialized and can be stopped cleanly.
 * @property {boolean} busy Whether a session is using the server right now.
 * @property {number} lastActiveAt When a session last used the server, in epoch milliseconds.
 * @property {number} [pressureIdleMs] How long the server must be unused to yield to memory pressure.
 *   Hosts of older versions do not say; theirs yield after PRESSURE_MIN_IDLE_MS.
 */

/** Unless its host says more, a server used this recently is not stopped for memory pressure. */
export const PRESSURE_MIN_IDLE_MS = 10_000;

/**
 * Decide how a host that wants a slot proceeds.
 * @template {PeerStatus} T
 * @param {readonly T[]} peers Admitted hosts of the same class, without the asking host.
 * @param {number} maxInstances
 * @param {number} [minIdleMs] How long a peer must be unused to be evicted for this request.
 * @param {number} [now]
 * @returns {{ action: "start" } | { action: "evict"; peer: T } | { action: "wait" }}
 */
export function admissionDecision(peers, maxInstances, minIdleMs = 0, now = Date.now()) {
  if (peers.length < maxInstances) return { action: "start" };
  const [victim] = peers
    .filter((peer) => evictable(peer) && now - peer.lastActiveAt >= minIdleMs)
    .toSorted(byLeastRecentlyUsed);
  return victim ? { action: "evict", peer: victim } : { action: "wait" };
}

/**
 * Whether the host with this key is the next to stop under memory pressure: the least recently
 * used server that nobody uses and that was unused long enough. Every host evaluates the same
 * list, so only one of them stops.
 * @param {string} key
 * @param {readonly PeerStatus[]} statuses All hosts, including the one asking.
 * @param {number} [now]
 */
export function isPressureVictim(key, statuses, now = Date.now()) {
  const [victim] = statuses
    .filter(
      (status) =>
        evictable(status) &&
        now - status.lastActiveAt >= (status.pressureIdleMs ?? PRESSURE_MIN_IDLE_MS),
    )
    .toSorted(byLeastRecentlyUsed);
  return victim?.key === key;
}

/**
 * @param {number | undefined} rssBytes
 * @param {number | undefined} limitBytes A limit of 0 or less is off.
 */
export function exceedsMemoryLimit(rssBytes, limitBytes) {
  return (
    rssBytes !== undefined && limitBytes !== undefined && limitBytes > 0 && rssBytes > limitBytes
  );
}

/**
 * @param {number | undefined} availableBytes
 * @param {number | undefined} thresholdBytes A threshold of 0 or less is off.
 */
export function belowAvailableMemory(availableBytes, thresholdBytes) {
  return (
    availableBytes !== undefined &&
    thresholdBytes !== undefined &&
    thresholdBytes > 0 &&
    availableBytes < thresholdBytes
  );
}

/** @param {PeerStatus} status */
function evictable(status) {
  return status.admitted && status.running && !status.busy;
}

/**
 * @param {PeerStatus} a
 * @param {PeerStatus} b
 */
function byLeastRecentlyUsed(a, b) {
  return a.lastActiveAt - b.lastActiveAt || a.key.localeCompare(b.key);
}

/**
 * Text for the agent when the host stopped a server that a session still had.
 * @param {{ reason?: unknown; rssBytes?: unknown; limitBytes?: unknown; maxInstances?: unknown; class?: unknown }} stop
 * @returns {string | undefined}
 */
export function stoppedServerNotice(stop) {
  const name = typeof stop.class === "string" ? stop.class : "The language server";
  const gigabytes = (/** @type {unknown} */ bytes) =>
    typeof bytes === "number" ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : "too much memory";
  if (stop.reason === "memory-limit")
    return `${name} was restarted: it used ${gigabytes(stop.rssBytes)} of memory, above the limit of ${gigabytes(stop.limitBytes)}. Its project is being indexed again, so the first results can take longer.`;
  if (stop.reason === "memory-pressure")
    return `${name} was stopped earlier because the machine was low on memory, and is started again for this request. Its project is being indexed again, so the first results can take longer.`;
  if (stop.reason === "evicted")
    return `${name} was stopped earlier to stay within the limit of ${typeof stop.maxInstances === "number" ? stop.maxInstances : "the configured number of"} instances per machine, and is started again for this request. Its project is being indexed again, so the first results can take longer.`;
  return undefined;
}
