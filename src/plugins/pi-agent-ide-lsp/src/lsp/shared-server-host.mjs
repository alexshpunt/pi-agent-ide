// @ts-check
// A detached process that runs one language server for every Pi session on this machine that
// attaches with the same configuration. shared-servers.ts starts it and describes the protocol.
// Plain JavaScript so it runs outside Pi's TypeScript loader.
import { readFileSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";

import spawnProcess from "cross-spawn";
import {
  CancellationTokenSource,
  createMessageConnection,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";

import { availableMemoryBytes, processTreeRss } from "./process-memory.mjs";
import {
  admissionDecision,
  belowAvailableMemory,
  exceedsMemoryLimit,
  isPressureVictim,
} from "./shared-server-policy.mjs";
import {
  configurationItems,
  LspFileWatchers,
  SHARED_DIAGNOSTICS_SUPERSEDED,
  SHARED_SERVER_HOLD,
  SHARED_SERVER_LIMIT,
  SHARED_SERVER_PROTOCOL,
  SHARED_SERVER_RELEASE,
  SHARED_SERVER_STOPPED,
  SHARED_SOURCE_CHANGED,
} from "./server-request-handlers.mjs";

/**
 * @typedef {object} AttachRequest
 * @property {number} protocol
 * @property {string} key
 * @property {readonly string[]} command
 * @property {string} cwd
 * @property {Record<string, string | undefined>} env
 * @property {unknown} settings
 * @property {Record<string, unknown>} initialize Initialize parameters of the attaching client.
 * @property {number} lingerMs
 * @property {number} timeoutMs
 * @property {string} serverClass Executable name of the server; hosts of one class share a limit.
 * @property {HostLimits} [limits]
 * @property {"status" | "evict"} [control] A peer host's question instead of a session's attach.
 */

/**
 * Limits the sessions' settings put on this machine's language servers.
 * @typedef {object} HostLimits
 * @property {number} [maxInstances] Servers of this class that may run at once; 0 or absent is no limit.
 * @property {string} [setting] The setting behind `maxInstances`.
 * @property {number} waitMs How long to wait for a free slot; 0 answers at once.
 * @property {number} [evictIdleMs] How long a peer must be unused to be evicted for this attach.
 * @property {number} lowAvailableBytes Idle servers stop below this much available memory; 0 is off.
 * @property {number} restartRssBytes A server above this much memory is restarted; 0 is off.
 * @property {number} [monitorMs] How often memory is checked; tests shorten it.
 * @property {number} [pressureIdleMs] How long a server must be unused to yield to memory pressure; tests shorten it.
 */

/**
 * What a host tells its peers.
 * @typedef {import("./shared-server-policy.mjs").PeerStatus & { pid: number; socketPath: string; rssBytes?: number }} HostStatus
 */

/**
 * @typedef {object} SessionDocument
 * @property {number} version Version the session uses for this document.
 * @property {string} text Text the session last synchronized.
 * @property {boolean} waitingForDiagnostics Whether this version still needs a report or rejection.
 * @property {number} syncedAt When the session sent this text, to tell it from later writes to the file.
 */

/**
 * @typedef {object} Session
 * @property {net.Socket} socket
 * @property {import("vscode-jsonrpc/node").MessageConnection} connection
 * @property {Map<string, SessionDocument>} documents
 * @property {Set<CancellationTokenSource>} requests
 * @property {number} holds Operations of the session that hold the server.
 * @property {boolean} starting Attached, and not yet initialized with the server.
 */

/**
 * @typedef {object} ServerDocument
 * @property {string} text Text the server currently has.
 * @property {number} version Version the server currently has.
 * @property {Set<Session>} holders Sessions that have the document open.
 * @property {{ version: number | undefined; current: number; diagnostics: unknown[] } | undefined} publication
 *   Latest push diagnostics and the server version that was current when they arrived.
 * @property {ReturnType<typeof setTimeout> | undefined} closeTimer Pending close after the last holder left.
 */

/**
 * @typedef {object} Server
 * @property {import("node:child_process").ChildProcess} process
 * @property {import("vscode-jsonrpc/node").MessageConnection} connection
 * @property {unknown} initializeResult
 */

const NO_SESSION_TIMEOUT_MS = 30_000;
/** A socket that refuses connections this long after it was created belongs to a dead host. */
const STALE_SOCKET_MS = 60_000;
/** Logs of failed hosts are kept this long for diagnosis. */
const FAILURE_LOG_MS = 24 * 60 * 60_000;
const DIAGNOSTICS = "textDocument/publishDiagnostics";
const SERVER_STATUS = "experimental/serverStatus";
/**
 * Keep a document open on the server this long after its last session closed it, never longer
 * than the server lingers. Sessions close a document after each operation and often reopen it at
 * once; closing and reopening would make the server analyze it again, and the clear it publishes
 * for the close could reach the reopened document before the new report.
 */
const DOCUMENT_CLOSE_DELAY_MS = 5_000;
/** How often the host checks its server's memory and the machine's. */
const MONITOR_INTERVAL_MS = 5_000;
/** A peer that does not answer a status question this soon counts as busy. */
const PEER_QUERY_TIMEOUT_MS = 2_000;
/** A peer needs its server's shutdown time to answer an eviction. */
const EVICT_TIMEOUT_MS = 15_000;
/** The admission lock is held for one eviction at most; an older one belongs to a dead host. */
const LOCK_STALE_MS = 30_000;
const SLOT_POLL_MS = 250;

const socketPath = process.argv[2] ?? "";
const key = process.argv[3] ?? "";
const logPath = process.argv[4] ?? "";
if (!socketPath || !key || !logPath) {
  process.exitCode = 2;
  throw new Error("Usage: shared-server-host.mjs <socket> <key> <log>");
}

/** @type {Set<Session>} */
const sessions = new Set();
/** @type {Map<string, ServerDocument>} */
const documents = new Map();
/** @type {Promise<Server> | undefined} */
let server;
/** Set once the server is initialized; notifications are written in the order they arrive. */
/** @type {Server | undefined} */
let running;
/** @type {LspFileWatchers | undefined} */
let fileWatchers;
let nextVersion = 0;
/** Set once the server versions its diagnostics; its unversioned pushes then describe closed documents. */
let versionedDiagnostics = false;
/**
 * Latest `experimental/serverStatus`; sessions that attach later receive it at once.
 * @type {unknown}
 */
let serverStatus;
/**
 * The server's dynamic registration of pull diagnostics; sessions that attach later receive it.
 * @type {{ id: string; method: string; registerOptions?: unknown } | undefined}
 */
let pullRegistration;
let lingerMs = 10 * 60_000;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let stopTimer = setTimeout(() => void stop(), NO_SESSION_TIMEOUT_MS);
let stopping = false;
/** Executable name of the server; hosts of one class share a limit. */
let serverClass = "";
/** Workspace the server runs for. */
let serverRoot = "";
/** @type {HostLimits} */
let limits = { waitMs: 0, lowAvailableBytes: 0, restartRssBytes: 0 };
/** Whether this host holds one of the limited slots of its class. */
let admitted = false;
/** Requests the server has not answered yet. */
let inFlight = 0;
let lastActiveAt = Date.now();
/** @type {number | undefined} */
let lastRss;
/**
 * Sessions that wait for the server to start, which a full class can delay.
 * @type {Set<net.Socket>}
 */
const attaching = new Set();
/** @type {{ class: string; maxInstances: number; roots: string[] } | undefined} */
let slotWait;
const directory = path.dirname(logPath);
const registrationPath = path.join(directory, `${key}.host`);

const listener = net.createServer((socket) => void accept(socket));
await listen();
void sweep();
let monitor = setTimeout(() => void monitorServer(), MONITOR_INTERVAL_MS);
for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"]))
  process.on(signal, () => void stop());
process.on("uncaughtException", () => void stop(1));
process.on("unhandledRejection", () => void stop(1));

/** Bind the socket; another live host for this key wins, and a stale socket file is replaced. */
async function listen() {
  try {
    await bind();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EADDRINUSE") throw error;
    if (await reachable(socketPath)) process.exit(0);
    await rm(socketPath, { force: true });
    await bind();
  }
}

/**
 * Remove files of hosts that ended without cleanup, for example when they were killed. Only
 * old sockets are probed: a new host creates its socket file just before it listens.
 */
async function sweep() {
  const directory = path.dirname(logPath);
  const now = Date.now();
  for (const name of await readdir(directory).catch(() => [])) {
    const file = path.join(directory, name);
    if (file === socketPath || file === logPath) continue;
    const changed = await stat(file).then(
      (stats) => stats.mtimeMs,
      () => now,
    );
    if (name.endsWith(".log") && now - changed > FAILURE_LOG_MS) await rm(file, { force: true });
    // Host copies that no start used for a day, and staging left by an interrupted copy.
    // A running host has already loaded its copy, and a start writes a removed copy again.
    if (/^(?:host|staging)-/u.test(name) && now - changed > FAILURE_LOG_MS)
      await rm(file, { recursive: true, force: true });
    if (name.endsWith(".sock") && now - changed > STALE_SOCKET_MS && !(await reachable(file)))
      await rm(file, { force: true });
  }
}

/** @returns {Promise<void>} */
function bind() {
  return new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socketPath, () => {
      listener.off("error", reject);
      resolve();
    });
  });
}

/**
 * @param {string} target
 * @returns {Promise<boolean>}
 */
function reachable(target) {
  return new Promise((resolve) => {
    const probe = net.connect(target);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Read the one-line attach request, then speak LSP with the session on the same socket.
 * @param {net.Socket} socket
 */
async function accept(socket) {
  socket.on("error", () => void 0);
  /** @type {AttachRequest} */
  let attach;
  try {
    attach = /** @type {AttachRequest} */ (JSON.parse(await readLine(socket)));
  } catch {
    socket.destroy();
    return;
  }
  if (attach.protocol !== SHARED_SERVER_PROTOCOL || attach.key !== key) {
    socket.end(`${JSON.stringify({ error: "Shared language server configuration mismatch" })}\n`);
    return;
  }
  if (attach.control !== undefined) {
    await answerPeer(socket, attach.control);
    return;
  }
  serverClass = attach.serverClass;
  serverRoot = attach.cwd;
  limits = attach.limits ?? limits;
  let started;
  // While another attach waits for a slot, one that may not wait gets its answer now.
  if (slotWait !== undefined && attach.limits?.waitMs === 0) {
    const error = limitError(attach, slotWait.roots, 0);
    socket.end(`${JSON.stringify({ error: error.message, code: SHARED_SERVER_LIMIT })}\n`);
    return;
  }
  attaching.add(socket);
  if (slotWait !== undefined) socket.write(`${JSON.stringify({ waiting: slotWait })}\n`);
  try {
    for (;;) {
      const pending = (server ??= startAdmitted(attach));
      try {
        started = await pending;
        break;
      } catch (error) {
        const { code, waitMs } = /** @type {{ code?: unknown; waitMs?: number }} */ (error);
        if (code !== SHARED_SERVER_LIMIT) throw error;
        // Nothing started: let the next attach try again.
        if (server === pending) server = undefined;
        // The attempt this attach joined did not wait for a slot, and this attach may.
        if (waitMs !== 0 || !attach.limits?.waitMs) throw error;
      }
    }
    running = started;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && "code" in error && error.code === SHARED_SERVER_LIMIT) {
      // Stop when nobody attaches again.
      if (sessions.size === 0) {
        clearTimeout(stopTimer);
        stopTimer = setTimeout(() => void stop(), NO_SESSION_TIMEOUT_MS);
      }
      socket.end(`${JSON.stringify({ error: message, code: SHARED_SERVER_LIMIT })}\n`);
      return;
    }
    socket.end(`${JSON.stringify({ error: message })}\n`);
    void stop(1);
    return;
  } finally {
    attaching.delete(socket);
  }
  if (stopping || socket.destroyed) {
    socket.destroy();
    return;
  }
  lingerMs = attach.lingerMs;
  clearTimeout(stopTimer);
  stopTimer = undefined;
  const session = openSession(socket, started);
  socket.write(`${JSON.stringify({ pid: started.process.pid })}\n`);
  session.connection.listen();
  if (serverStatus !== undefined) notifySession(session, SERVER_STATUS, serverStatus);
  registerPull(session);
  // readLine paused the socket; a new data listener does not resume an explicitly paused stream.
  socket.resume();
}

/**
 * @param {net.Socket} socket
 * @returns {Promise<string>}
 */
function readLine(socket) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    /** @param {Buffer} chunk */
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf(10);
      if (end === -1) return;
      cleanup();
      socket.pause();
      if (end + 1 < buffered.length) socket.unshift(buffered.subarray(end + 1));
      resolve(buffered.subarray(0, end).toString("utf8"));
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("Session closed before attaching"));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
  });
}
/**
 * Wait for a slot of the server's class, then start the server. Hosts of one class on this
 * machine share `maxInstances` slots: a full class frees the least recently used idle server, or
 * makes the attach wait while all of them are busy.
 * @param {AttachRequest} attach
 * @returns {Promise<Server>}
 */
async function startAdmitted(attach) {
  await admit(attach);
  try {
    const started = await startServer(attach);
    clearTimeout(monitor);
    monitor = setTimeout(() => void monitorServer(), limits.monitorMs ?? MONITOR_INTERVAL_MS);
    return started;
  } catch (error) {
    admitted = false;
    await rm(registrationPath, { force: true }).catch(() => void 0);
    throw error;
  }
}

/** @param {AttachRequest} attach */
async function admit(attach) {
  const maxInstances = attach.limits?.maxInstances ?? 0;
  if (maxInstances <= 0) {
    admitted = true;
    await writeRegistration();
    return;
  }
  const waitMs = attach.limits?.waitMs ?? 0;
  const deadline = Date.now() + waitMs;
  const started = Date.now();
  let evictions = 0;
  try {
    for (;;) {
      const decision = await withAdmissionLock(async () => {
        const peers = (await listPeers()).filter(
          (peer) => peer.class === attach.serverClass && peer.admitted,
        );
        const next = admissionDecision(peers, maxInstances, attach.limits?.evictIdleMs);
        if (next.action === "start") {
          admitted = true;
          await writeRegistration();
        } else if (next.action === "evict") await evictPeer(next.peer);
        return { ...next, peers };
      });
      if (decision.action === "start") return;
      // A peer that became busy refuses its eviction; look again, but not forever.
      if (decision.action === "evict" && ++evictions <= 10) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      // An attach that does not wait must not look like one that does.
      if (slotWait === undefined && waitMs > 0) {
        slotWait = {
          class: attach.serverClass,
          maxInstances,
          roots: decision.peers.map((peer) => peer.root),
        };
        for (const waiting of attaching)
          waiting.write(`${JSON.stringify({ waiting: slotWait })}\n`);
      }
      if (Date.now() >= deadline) {
        const seconds = Math.round((Date.now() - started) / 1000);
        throw limitError(
          attach,
          decision.peers.map((peer) => peer.root),
          waitMs,
          seconds,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
    }
  } finally {
    slotWait = undefined;
  }
}

/**
 * The answer to an attach that got no slot.
 * @param {AttachRequest} attach
 * @param {readonly string[]} roots Workspaces of the servers that hold the slots.
 * @param {number} waitMs How long the attach was allowed to wait.
 * @param {number} [seconds] How long it waited.
 */
function limitError(attach, roots, waitMs, seconds = 0) {
  const max = attach.limits?.maxInstances ?? 0;
  const setting = attach.limits?.setting ?? "the maximum in the IDE settings";
  const holders = roots.length > 0 ? roots.join(", ") : undefined;
  const message =
    waitMs === 0
      ? `[lsp] ${attach.serverClass} not started: every slot of ${setting} = ${max} is in use${holders ? ` by ${holders}` : ""}`
      : `[lsp] ${attach.serverClass}: waited ${seconds} s for a free slot. This machine runs at most ${max} ${attach.serverClass} instances and all of them are busy${holders ? ` (${holders})` : ""}. Try again shortly, or raise ${setting}.`;
  return Object.assign(new Error(message), { code: SHARED_SERVER_LIMIT, waitMs });
}

/**
 * Run `action` while no other host decides about slots: counting the servers and claiming a slot
 * must not interleave, or two starting hosts would both see a free one.
 * @template T
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
async function withAdmissionLock(action) {
  const lock = path.join(directory, "admission.lock");
  const deadline = Date.now() + LOCK_STALE_MS + EVICT_TIMEOUT_MS;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
      const { mtimeMs } = await stat(lock).catch(() => ({ mtimeMs: Date.now() }));
      if (Date.now() - mtimeMs > LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
      else if (Date.now() > deadline)
        throw new Error("Shared language server admission is busy", { cause: error });
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await action();
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => void 0);
  }
}

/** @returns {boolean} Whether a session uses the server right now. */
function isBusy() {
  if (server !== undefined && running === undefined) return true;
  if (inFlight > 0) return true;
  for (const session of sessions) if (session.starting || session.holds > 0) return true;
  for (const document of documents.values()) if (document.holders.size > 0) return true;
  return false;
}

/** Note that a session used the server, for least-recently-used decisions. */
function markActive() {
  lastActiveAt = Date.now();
}

/** @returns {HostStatus} */
function ownStatus() {
  return {
    key,
    class: serverClass,
    root: serverRoot,
    admitted,
    running: running !== undefined && !stopping,
    busy: isBusy(),
    lastActiveAt,
    ...(limits.pressureIdleMs !== undefined && { pressureIdleMs: limits.pressureIdleMs }),
    pid: process.pid,
    socketPath,
    ...(lastRss !== undefined && { rssBytes: lastRss }),
  };
}

/** Publish this host's slot so its peers count it; written atomically, they read it unlocked. */
async function writeRegistration() {
  const staging = `${registrationPath}.${process.pid}.tmp`;
  await writeFile(staging, JSON.stringify(ownStatus()));
  await rename(staging, registrationPath);
}

/**
 * The hosts of this directory that are alive, with their current state. Registrations of dead
 * hosts are removed. A host that does not answer counts as busy.
 * @returns {Promise<HostStatus[]>}
 */
async function listPeers() {
  const names = (await readdir(directory).catch(() => [])).filter(
    (name) => name.endsWith(".host") && name !== `${key}.host`,
  );
  const peers = await Promise.all(
    names.map(async (name) => {
      const file = path.join(directory, name);
      /** @type {HostStatus} */
      let registered;
      try {
        registered = /** @type {HostStatus} */ (JSON.parse(await readFile(file, "utf8")));
      } catch {
        return undefined;
      }
      if (!processAlive(registered.pid)) {
        await rm(file, { force: true }).catch(() => void 0);
        return undefined;
      }
      return (await askPeer(registered, "status")) ?? { ...registered, busy: true };
    }),
  );
  return peers.filter((peer) => peer !== undefined);
}

/** @param {number} pid */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/**
 * Ask a peer host a question and read its one-line answer.
 * @param {{ key: string; socketPath: string }} peer
 * @param {"status" | "evict"} control
 * @param {number} [timeoutMs]
 * @returns {Promise<HostStatus | undefined>}
 */
function askPeer(peer, control, timeoutMs = PEER_QUERY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const connection = net.connect(peer.socketPath);
    let buffered = "";
    const finish = (/** @type {HostStatus | undefined} */ value) => {
      clearTimeout(timer);
      connection.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    connection.setEncoding("utf8");
    connection.once("connect", () =>
      connection.write(
        `${JSON.stringify({ protocol: SHARED_SERVER_PROTOCOL, key: peer.key, control })}\n`,
      ),
    );
    connection.on("data", (chunk) => {
      buffered += chunk;
      const end = buffered.indexOf("\n");
      if (end === -1) return;
      try {
        finish(/** @type {HostStatus} */ (JSON.parse(buffered.slice(0, end))));
      } catch {
        finish(undefined);
      }
    });
    connection.once("error", () => finish(undefined));
    connection.once("close", () => finish(undefined));
  });
}

/**
 * Stop a peer's idle server so this host can take its slot; returns once the server is gone.
 * @param {HostStatus} peer
 */
async function evictPeer(peer) {
  await askPeer(peer, "evict", EVICT_TIMEOUT_MS);
}

/**
 * Answer a question of a peer host.
 * @param {net.Socket} socket
 * @param {"status" | "evict"} control
 */
async function answerPeer(socket, control) {
  if (control === "status") {
    socket.end(`${JSON.stringify(ownStatus())}\n`);
    return;
  }
  if (isBusy() || running === undefined || stopping) {
    socket.end(`${JSON.stringify({ stopped: false })}\n`);
    return;
  }
  await stop(
    0,
    { reason: "evicted", class: serverClass, maxInstances: limits.maxInstances },
    () => new Promise((resolve) => socket.end(`${JSON.stringify({ stopped: true })}\n`, resolve)),
  );
}

/** Stop servers of removed workspaces, oversized servers and idle servers under pressure. */
async function monitorServer() {
  try {
    if (running === undefined || stopping) return;
    const rootMissing = await stat(serverRoot).then(
      (root) => !root.isDirectory(),
      (error) => {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        return code === "ENOENT" || code === "ENOTDIR";
      },
    );
    if (rootMissing) {
      await stop(0, { reason: "workspace-removed", class: serverClass });
      return;
    }
    // eslint-disable-next-line typescript/no-unnecessary-condition -- a stop can happen while awaiting
    if (stopping) return;
    const serverPid = running.process.pid;
    const rssBytes = serverPid === undefined ? undefined : await processTreeRss(serverPid);
    lastRss = rssBytes;
    // eslint-disable-next-line typescript/no-unnecessary-condition -- a stop can happen while awaiting
    if (stopping) return;
    if (exceedsMemoryLimit(rssBytes, limits.restartRssBytes)) {
      await stop(0, {
        reason: "memory-limit",
        class: serverClass,
        rssBytes,
        limitBytes: limits.restartRssBytes,
      });
      return;
    }
    if (isBusy() || limits.lowAvailableBytes <= 0) return;
    const availableBytes = await availableMemoryBytes();
    if (!belowAvailableMemory(availableBytes, limits.lowAvailableBytes)) return;
    const statuses = [ownStatus(), ...(await listPeers())];
    // eslint-disable-next-line typescript/no-unnecessary-condition -- a stop can happen while awaiting
    if (stopping || isBusy() || !isPressureVictim(key, statuses)) return;
    await stop(0, {
      reason: "memory-pressure",
      class: serverClass,
      availableBytes,
      thresholdBytes: limits.lowAvailableBytes,
    });
  } finally {
    if (!stopping)
      monitor = setTimeout(() => void monitorServer(), limits.monitorMs ?? MONITOR_INTERVAL_MS);
  }
}

/**
 * Start and initialize the language server with the first session's configuration.
 * @param {AttachRequest} attach
 * @returns {Promise<Server>}
 */
async function startServer(attach) {
  const [command, ...args] = attach.command;
  if (!command) throw new Error("Shared language server has no command");
  const child = spawnProcess(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: attach.cwd,
    env: attach.env,
  });
  let stderr = "";
  // A server can exit before its last stderr output arrives; startup errors wait for it.
  const stderrEnded = new Promise((resolve) => {
    child.stderr?.once("end", resolve);
    child.stderr?.once("close", resolve);
  });
  /** @type {number | null | undefined} */
  let exitCode;
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => {
      exitCode = code;
      resolve(undefined);
    });
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (/** @type {string} */ chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  child.stdin?.on("error", () => void 0);
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    // The server exited on its own. Record why and fail, so that the log stays for diagnosis; a
    // clean stop deletes it.
    void Promise.race([stderrEnded, new Promise((resolve) => setTimeout(resolve, 250))]).then(
      () => {
        const output = stderr.trim();
        process.stderr.write(
          `${new Date().toISOString()} ${command} exited with ${signal ? `signal ${signal}` : `code ${String(code)}`}${output ? `:\n${output}` : ""}\n`,
        );
        void stop(1);
      },
    );
  });

  const connection = createMessageConnection(
    new StreamMessageReader(/** @type {import("node:stream").Readable} */ (child.stdout)),
    new StreamMessageWriter(/** @type {import("node:stream").Writable} */ (child.stdin)),
  );
  connection.onError(() => void 0);
  const watchers = new LspFileWatchers(
    attach.cwd,
    (change) =>
      void connection
        .sendNotification("workspace/didChangeWatchedFiles", { changes: [change] })
        .catch(() => void 0),
    () => void 0,
  );
  fileWatchers = watchers;
  connection.onRequest(
    "client/registerCapability",
    async (
      /** @type {{ registrations: { id: string; method: string; registerOptions?: { watchers?: import("./file-watchers.js").WatchPattern[] } }[] }} */ parameters,
    ) => {
      for (const registration of parameters.registrations) {
        if (registration.method === "workspace/didChangeConfiguration") continue;
        if (registration.method === "textDocument/diagnostic") {
          // Each session reads diagnostics itself, so each learns that it can pull them.
          pullRegistration = registration;
          for (const session of sessions) registerPull(session);
          continue;
        }
        if (registration.method !== "workspace/didChangeWatchedFiles")
          throw new Error(`Unsupported dynamic capability: ${registration.method}`);
        await watchers.register(registration.id, registration.registerOptions?.watchers ?? []);
      }
      return null;
    },
  );
  connection.onRequest(
    "client/unregisterCapability",
    (/** @type {{ unregisterations: { id: string }[] }} */ parameters) => {
      for (const registration of parameters.unregisterations) {
        if (registration.id === pullRegistration?.id) {
          pullRegistration = undefined;
          for (const session of sessions)
            void session.connection
              .sendRequest("client/unregisterCapability", { unregisterations: [registration] })
              .catch(() => void 0);
        } else watchers.unregister(registration.id);
      }
      return null;
    },
  );
  connection.onRequest("window/workDoneProgress/create", () => null);
  // A pull-diagnostic server asks for new pulls after results change; pyright exits when this
  // request fails. Each session pulls its own documents.
  connection.onRequest("workspace/diagnostic/refresh", () => {
    for (const session of sessions)
      void session.connection.sendRequest("workspace/diagnostic/refresh").catch(() => void 0);
    return null;
  });
  connection.onRequest(
    "workspace/configuration",
    (/** @type {{ items: { section?: string }[] }} */ parameters) =>
      configurationItems(attach.settings, parameters.items),
  );
  connection.onRequest(
    "workspace/workspaceFolders",
    () => attach.initialize.workspaceFolders ?? null,
  );
  connection.onNotification((method, parameters) => publishToSessions(method, parameters));
  connection.listen();

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timeout;
  try {
    /** @type {unknown} */
    const initializeResult = await Promise.race([
      connection.sendRequest(/** @type {string} */ ("initialize"), {
        ...attach.initialize,
        processId: process.pid,
      }),
      new Promise((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Shared language server initialize timed out")),
          attach.timeoutMs,
        );
      }),
      // A server that exits does not answer; its pending initialize would wait for the timeout.
      exited.then(() => {
        throw new Error("Shared language server exited during startup");
      }),
    ]);
    await connection.sendNotification("initialized", {});
    if (attach.settings !== undefined)
      await connection.sendNotification("workspace/didChangeConfiguration", {
        settings: attach.settings,
      });
    return { process: child, connection, initializeResult };
  } catch (error) {
    // A failed initialize write can precede the exit event and the server's last stderr output.
    await Promise.race([
      Promise.all([stderrEnded, exited]),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
    const detail = stderr.trim();
    const exit =
      exitCode === undefined
        ? ""
        : `exited during startup${exitCode === null ? "" : ` with code ${exitCode}`}`;
    if (!detail && !exit) throw error;
    throw new Error([exit, detail].filter(Boolean).join(": "), { cause: error });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Route one session's LSP traffic to the shared server.
 * @param {net.Socket} socket
 * @param {Server} started
 * @returns {Session}
 */
function openSession(socket, started) {
  const connection = createMessageConnection(
    new StreamMessageReader(socket),
    new StreamMessageWriter(socket),
  );
  /** @type {Session} */
  const session = {
    socket,
    connection,
    documents: new Map(),
    requests: new Set(),
    holds: 0,
    starting: true,
  };
  sessions.add(session);
  connection.onError(() => void 0);
  connection.onClose(() => detach(session));
  socket.once("close", () => detach(session));

  connection.onRequest("initialize", () => started.initializeResult);
  connection.onRequest("shutdown", () => {
    releaseDocuments(session);
    return null;
  });
  connection.onNotification("exit", () => {
    socket.end();
  });
  connection.onRequest(SHARED_SERVER_HOLD, () => {
    // This host already decided to stop: the session must attach to a new server.
    if (stopping) throw new Error("The language server stops.");
    session.holds++;
    markActive();
    return null;
  });
  connection.onNotification(SHARED_SERVER_RELEASE, () => {
    session.holds = Math.max(0, session.holds - 1);
    markActive();
  });
  // The host initialized the server and serves settings itself.
  connection.onNotification("initialized", () => {
    session.starting = false;
    markActive();
  });
  connection.onNotification("workspace/didChangeConfiguration", () => void 0);
  connection.onNotification(
    "textDocument/didOpen",
    (
      /** @type {{ textDocument: { uri: string; languageId: string; version: number; text: string } }} */ {
        textDocument,
      },
    ) => {
      const existing = documents.get(textDocument.uri);
      clearTimeout(existing?.closeTimer);
      if (existing) existing.closeTimer = undefined;
      else {
        const version = ++nextVersion;
        documents.set(textDocument.uri, {
          text: textDocument.text,
          version,
          holders: new Set(),
          publication: undefined,
          closeTimer: undefined,
        });
        notifyServer("textDocument/didOpen", { textDocument: { ...textDocument, version } });
      }
      session.documents.set(textDocument.uri, {
        version: textDocument.version,
        text: textDocument.text,
        waitingForDiagnostics: true,
        syncedAt: Date.now(),
      });
      documents.get(textDocument.uri)?.holders.add(session);
      align(session, textDocument.uri);
    },
  );
  connection.onNotification(
    "textDocument/didChange",
    (
      /** @type {{ textDocument: { uri: string; version: number }; contentChanges: { text: string; range?: unknown }[] }} */ {
        textDocument,
        contentChanges,
      },
    ) => {
      const owned = session.documents.get(textDocument.uri);
      const text = contentChanges.at(-1)?.text;
      // LspClient always sends full text; ranges would make the shared text unknown.
      if (!owned || text === undefined || contentChanges.some((change) => change.range)) return;
      owned.version = textDocument.version;
      // Retrying diagnostics for the same bytes does not make an old copy newer than disk.
      if (owned.text !== text) owned.syncedAt = Date.now();
      owned.text = text;
      owned.waitingForDiagnostics = true;
      align(session, textDocument.uri);
    },
  );
  connection.onNotification(
    "textDocument/didClose",
    (/** @type {{ textDocument: { uri: string } }} */ { textDocument }) =>
      closeDocument(session, textDocument.uri),
  );
  connection.onNotification((method, parameters) => notifyServer(method, parameters));
  connection.onRequest(async (method, parameters, token) => {
    const callContinuation =
      method === "callHierarchy/incomingCalls" || method === "callHierarchy/outgoingCalls";
    const requestUri = documentUriOf(parameters);
    const itemUri = /** @type {{ item?: { uri?: unknown } } | undefined} */ (parameters)?.item?.uri;
    const uri = callContinuation && typeof itemUri === "string" ? itemUri : requestUri;
    // A hierarchy item already belongs to a server snapshot. Do not change that snapshot to
    // serve the continuation.
    if (uri && !callContinuation) align(session, uri);
    const unversionedNavigation =
      method === "textDocument/documentSymbol" ||
      method === "textDocument/references" ||
      method === "textDocument/prepareCallHierarchy" ||
      callContinuation;
    // The server answers for the text it has now. Another session's text may replace it before
    // the answer arrives, so the versions are mapped as they were when the request was sent.
    const owned = uri === undefined ? undefined : session.documents.get(uri);
    const document = uri === undefined ? undefined : documents.get(uri);
    // If align kept newer on-disk text, these ranges cannot be interpreted in the caller's
    // copy. In particular, a rename's position might now name a different overload.
    if (
      owned &&
      document &&
      document.text !== owned.text &&
      (unversionedNavigation || method === "textDocument/rename")
    )
      throw new ResponseError(SHARED_SOURCE_CHANGED, "The language server has newer file text.");
    const sent =
      uri !== undefined && owned && document && document.text === owned.text
        ? { uri, server: document.version, session: owned.version }
        : undefined;
    const documentVersion = document?.version;
    const renameVersions =
      method === "textDocument/rename"
        ? new Map(
            [...session.documents].map(([uri, copy]) => {
              const active = documents.get(uri);
              return [uri, active?.text === copy.text ? active.version : undefined];
            }),
          )
        : undefined;
    const cancellation = new CancellationTokenSource();
    const forward = token.onCancellationRequested(() => cancellation.cancel());
    session.requests.add(cancellation);
    inFlight++;
    markActive();
    try {
      /** @type {unknown} */
      const result = await started.connection.sendRequest(method, parameters, cancellation.token);
      // Navigation replies carry ranges but no version to tie them to the request's text.
      if (
        unversionedNavigation &&
        uri !== undefined &&
        documents.get(uri)?.version !== documentVersion
      )
        throw new ResponseError(
          SHARED_SOURCE_CHANGED,
          "The language server could not answer from one document version because the file changed.",
        );
      if (renameVersions && !unversionedRenameMatches(result, renameVersions))
        throw new ResponseError(
          SHARED_SOURCE_CHANGED,
          "The language server text changed during rename.",
        );
      return sessionVersions(session, result, sent);
    } finally {
      inFlight--;
      markActive();
      forward.dispose();
      session.requests.delete(cancellation);
      cancellation.dispose();
    }
  });
  return session;
}

/**
 * Give the server this session's text before its request or after its change, then replay
 * diagnostics the server already published for that text.
 * @param {Session} session
 * @param {string} uri
 */
function align(session, uri) {
  markActive();
  const owned = session.documents.get(uri);
  const document = documents.get(uri);
  if (!owned || !document) return;
  if (document.text !== owned.text) {
    // Another process wrote the file after this session sent its copy, so the copy is older than
    // the file. Putting it back would make the server reparse and cancel the other sessions'
    // requests; that session catches up with its next request or edit. A copy sent after the
    // file's last write, such as an unsaved proposal, still reaches the server.
    if (newerFileTime(uri, document.text, owned.syncedAt) !== undefined) {
      discardDiagnostics(session, uri, owned);
      return;
    }
    document.text = owned.text;
    document.version = ++nextVersion;
    document.publication = undefined;
    notifyServer("textDocument/didChange", {
      textDocument: { uri, version: document.version },
      contentChanges: [{ text: owned.text }],
    });
    nextDiagnosticSession(uri, document);
    return;
  }
  const publication = document.publication;
  if (publication?.current !== document.version) return;
  owned.waitingForDiagnostics = false;
  notifySession(session, DIAGNOSTICS, {
    uri,
    ...(publication.version !== undefined && { version: owned.version }),
    diagnostics: publication.diagnostics,
  });
}

/**
 * Return the file's modification time only when it is newer and matches the server text.
 * @param {string} uri
 * @param {string} serverText
 * @param {number} since
 */
function newerFileTime(uri, serverText, since) {
  if (!uri.startsWith("file:")) return undefined;
  try {
    const file = fileURLToPath(uri);
    const { mtimeMs } = statSync(file);
    if (mtimeMs > since && readFileSync(file, "utf8") === serverText) return mtimeMs;
  } catch {
    // Documents that are not readable local files are never superseded by a disk write.
  }
  return undefined;
}

/**
 * @param {Session} session
 * @param {string} uri
 * @param {SessionDocument} owned
 */
function discardDiagnostics(session, uri, owned) {
  if (!owned.waitingForDiagnostics) return;
  owned.waitingForDiagnostics = false;
  notifySession(session, SHARED_DIAGNOSTICS_SUPERSEDED, { uri, version: owned.version });
}

/**
 * Reject pending copies that won't be served because the active text is newer disk text.
 * Return the first remaining waiter whose text still needs to be sent to the server.
 * @param {string} uri
 * @param {ServerDocument} document
 */
function nextDiagnosticSession(uri, document) {
  const waiting = [];
  let oldest = Infinity;
  for (const session of document.holders) {
    const owned = session.documents.get(uri);
    if (!owned?.waitingForDiagnostics || owned.text === document.text) continue;
    waiting.push({ session, owned });
    oldest = Math.min(oldest, owned.syncedAt);
  }
  if (!waiting.length) return undefined;
  const modified = newerFileTime(uri, document.text, oldest);
  let next;
  for (const { session, owned } of waiting) {
    if (modified !== undefined && modified > owned.syncedAt)
      discardDiagnostics(session, uri, owned);
    else next ??= session;
  }
  return next;
}

/**
 * Deliver server notifications. Diagnostics of an open document reach only the sessions whose
 * text the server has, under their own document versions; others go to every session.
 * @param {string} method
 * @param {unknown} parameters
 */
function publishToSessions(method, parameters) {
  const publication = /** @type {{ uri?: unknown; version?: unknown; diagnostics?: unknown }} */ (
    parameters ?? {}
  );
  const document =
    method === DIAGNOSTICS && typeof publication.uri === "string"
      ? documents.get(publication.uri)
      : undefined;
  if (method === SERVER_STATUS) serverStatus = parameters;
  const version = typeof publication.version === "number" ? publication.version : undefined;
  if (method === DIAGNOSTICS && version !== undefined) versionedDiagnostics = true;
  if (!document || !Array.isArray(publication.diagnostics)) {
    for (const session of sessions) notifySession(session, method, parameters);
    return;
  }
  // Such a server omits the version only for a document it sees as closed, so an unversioned push
  // for an open document predates its latest didOpen, such as the clear for a close that a quick
  // reopen followed.
  if (version === undefined && versionedDiagnostics) return;
  if (version !== undefined && version !== document.version) return;
  document.publication = {
    version,
    current: document.version,
    diagnostics: publication.diagnostics,
  };
  for (const session of document.holders) {
    const owned = session.documents.get(/** @type {string} */ (publication.uri));
    if (owned?.text !== document.text) continue;
    owned.waitingForDiagnostics = false;
    notifySession(session, DIAGNOSTICS, {
      ...publication,
      ...(version !== undefined && { version: owned.version }),
    });
  }
  // The server may never publish for a version it did not finish analyzing. Give it
  // the next pending copy, unless that copy was superseded by a disk write.
  const uri = /** @type {string} */ (publication.uri);
  const next = nextDiagnosticSession(uri, document);
  if (next) align(next, uri);
}

/**
 * Report document versions in results, such as rename edits, in the session's numbering.
 * A version that is not the session's current text never matches one of its versions.
 * @param {Session} session
 * @param {unknown} value
 * @param {{ uri: string; server: number; session: number }} [sent] the requested
 *   document's server and session versions when the request was sent
 * @returns {unknown}
 */
function sessionVersions(session, value, sent) {
  if (Array.isArray(value)) return value.map((item) => sessionVersions(session, item, sent));
  if (typeof value !== "object" || value === null) return value;
  const mapped = Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, sessionVersions(session, item, sent)]),
  );
  const identifier = /** @type {{ textDocument?: { uri?: unknown; version?: unknown } }} */ (mapped)
    .textDocument;
  if (sent !== undefined && identifier?.uri === sent.uri && identifier.version === sent.server) {
    mapped.textDocument = { ...identifier, version: sent.session };
  } else if (typeof identifier?.uri === "string" && typeof identifier.version === "number") {
    const owned = session.documents.get(identifier.uri);
    const document = documents.get(identifier.uri);
    const current =
      owned && document && document.version === identifier.version && document.text === owned.text;
    mapped.textDocument = { ...identifier, version: current ? owned.version : -1 };
  }
  return mapped;
}

/**
 * Unversioned edits for an already-open participant are usable only if the session's text
 * was active when the request started and that server revision stayed active. Unopened
 * participants are only discovered here; the planner synchronizes them before using edits.
 * @param {unknown} result
 * @param {Map<string, number | undefined>} versions
 */
function unversionedRenameMatches(result, versions) {
  const edit = /** @type {{
    changes?: Record<string, unknown>;
    documentChanges?: { textDocument?: { uri: string; version?: number | null } }[];
  } | null} */ (result);
  const uris = [
    ...Object.keys(edit?.changes ?? {}),
    ...(edit?.documentChanges ?? []).flatMap(({ textDocument }) =>
      textDocument && textDocument.version == null ? [textDocument.uri] : [],
    ),
  ];
  return uris.every((uri) => {
    if (!versions.has(uri)) return true;
    const version = versions.get(uri);
    return version !== undefined && documents.get(uri)?.version === version;
  });
}

/** @param {unknown} parameters */
function documentUriOf(parameters) {
  const uri = /** @type {{ textDocument?: { uri?: unknown } } | undefined} */ (parameters)
    ?.textDocument?.uri;
  return typeof uri === "string" ? uri : undefined;
}

/**
 * @param {Session} session
 * @param {string} uri
 */
function closeDocument(session, uri) {
  session.documents.delete(uri);
  const document = documents.get(uri);
  if (!document) return;
  document.holders.delete(session);
  if (document.holders.size > 0) return;
  clearTimeout(document.closeTimer);
  document.closeTimer = setTimeout(
    () => {
      if (documents.get(uri) !== document || document.holders.size > 0) return;
      documents.delete(uri);
      notifyServer("textDocument/didClose", { textDocument: { uri } });
    },
    Math.min(lingerMs, DOCUMENT_CLOSE_DELAY_MS),
  );
}

/** @param {Session} session */
function releaseDocuments(session) {
  for (const uri of [...session.documents.keys()]) closeDocument(session, uri);
}

/** @param {Session} session */
function detach(session) {
  if (!sessions.delete(session)) return;
  for (const request of session.requests) request.cancel();
  releaseDocuments(session);
  session.connection.dispose();
  if (sessions.size === 0 && !stopping) {
    clearTimeout(stopTimer);
    stopTimer = setTimeout(() => void stop(), lingerMs);
  }
}

/**
 * @param {string} method
 * @param {unknown} parameters
 */
function notifyServer(method, parameters) {
  markActive();
  void running?.connection.sendNotification(method, parameters).catch(() => void 0);
}

/**
 * Tell a session that the server registered pull diagnostics.
 * @param {Session} session
 */
function registerPull(session) {
  if (pullRegistration === undefined) return;
  void session.connection
    .sendRequest("client/registerCapability", { registrations: [pullRegistration] })
    .catch(() => void 0);
}

/**
 * @param {Session} session
 * @param {string} method
 * @param {unknown} parameters
 */
function notifySession(session, method, parameters) {
  void session.connection.sendNotification(method, parameters).catch(() => void 0);
}

/**
 * Stop the server, disconnect every session and remove the socket.
 * @param {number} [exitCode]
 * @param {Record<string, unknown>} [reason] Why the host stops on its own; sessions are told first.
 * @param {() => Promise<void>} [stopped] Runs once the server is gone, before the host exits.
 */
async function stop(exitCode = 0, reason, stopped) {
  if (stopping) return;
  stopping = true;
  clearTimeout(stopTimer);
  clearTimeout(monitor);
  listener.close();
  // A new host may bind this path while the server shuts down.
  if (process.platform !== "win32") await rm(socketPath, { force: true }).catch(() => void 0);
  if (reason !== undefined)
    await Promise.all(
      [...sessions].map((session) =>
        Promise.race([
          session.connection.sendNotification(SHARED_SERVER_STOPPED, reason).catch(() => void 0),
          new Promise((resolve) => setTimeout(resolve, 500)),
        ]),
      ),
    );
  for (const session of sessions) session.socket.destroy();
  const started = await server?.catch(() => undefined);
  fileWatchers?.dispose();
  if (started && started.process.exitCode === null && started.process.signalCode === null) {
    const exited = new Promise((resolve) => started.process.once("exit", resolve));
    await Promise.race([
      started.connection
        .sendRequest("shutdown")
        .then(() => started.connection.sendNotification("exit"))
        .catch(() => void 0),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    started.process.kill("SIGTERM");
    const killed = setTimeout(() => started.process.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(killed);
  }
  // The slot is free once the server has exited.
  await rm(registrationPath, { force: true }).catch(() => void 0);
  await stopped?.();
  if (exitCode === 0) await rm(logPath, { force: true }).catch(() => void 0);
  process.exit(exitCode);
}
