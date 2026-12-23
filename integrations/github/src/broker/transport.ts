import { createServer, type Server, type Socket } from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { NoticeInput, NoticeReply } from "./notices.ts";

export interface GithubEvent {
  seq: number;
  delivery: string;
  event: string;
  receivedAt: string;
  repository: string;
  defaultBranch: string;
  payload: unknown;
}

export interface StreamOptions {
  url: string;
  token: string;
  signal: AbortSignal;
  getLastSeq(): number | undefined;
  onEvent(event: GithubEvent): Promise<void>;
  onBatch?(): void;
  onReset(reset: { oldestSeq: number; latestSeq: number }): Promise<void>;
  onConnected(receiver: { allBranches: boolean }): Promise<void>;
  onDown(error: Error): void;
  onRecovery(): void;
}

const DOWN_AFTER_MS = 180_000;
const STALE_AFTER_MS = 90_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseEvent(value: unknown): GithubEvent {
  if (
    !record(value) ||
    !sequence(value.seq) ||
    typeof value.delivery !== "string" ||
    typeof value.event !== "string" ||
    typeof value.receivedAt !== "string" ||
    typeof value.repository !== "string" ||
    typeof value.defaultBranch !== "string" ||
    !("payload" in value)
  ) {
    throw new Error("Invalid GitHub stream event");
  }
  return {
    seq: value.seq,
    delivery: value.delivery,
    event: value.event,
    receivedAt: value.receivedAt,
    repository: value.repository,
    defaultBranch: value.defaultBranch,
    payload: value.payload,
  };
}

async function consumeStream(
  response: Response,
  options: StreamOptions,
  touch: () => void,
): Promise<void> {
  if (!response.body) throw new Error("GitHub stream has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let type = "";
  let id = "";
  let data: string[] = [];
  let frameSize = 0;

  async function dispatch() {
    if (!data.length) return;
    const value: unknown = JSON.parse(data.join("\n"));
    if (type === "github") {
      const event = parseEvent(value);
      if (id !== String(event.seq))
        throw new Error("GitHub stream event ID does not match sequence");
      await options.onEvent(event);
    } else if (type === "reset") {
      if (!record(value) || !sequence(value.oldestSeq) || !sequence(value.latestSeq))
        throw new Error("Invalid stream reset");
      await options.onReset({ oldestSeq: value.oldestSeq, latestSeq: value.latestSeq });
    } else if (type === "heartbeat") {
      if (!record(value) || typeof value.time !== "string" || !sequence(value.latestSeq))
        throw new Error("Invalid stream heartbeat");
    }
    touch();
  }

  try {
    for await (const value of { [Symbol.asyncIterator]: () => ({ next: () => reader.read() }) }) {
      // A read chunk bounds route reuse without delaying events or retaining a long-lived cache.
      options.onBatch?.();
      pending += decoder.decode(value, { stream: true });
      if (pending.length > MAX_FRAME_BYTES) throw new Error("GitHub stream frame is too large");
      let newline: number;
      while ((newline = pending.indexOf("\n")) !== -1) {
        let line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line) {
          await dispatch();
          type = "";
          id = "";
          data = [];
          frameSize = 0;
          continue;
        }
        frameSize += line.length;
        if (frameSize > MAX_FRAME_BYTES) throw new Error("GitHub stream frame is too large");
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let fieldValue = colon < 0 ? "" : line.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "event") type = fieldValue;
        else if (field === "id") id = fieldValue;
        else if (field === "data") data.push(fieldValue);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Reconnects until aborted. onEvent must durably save the sequence before it resolves. */
export async function runEventStream(options: StreamOptions): Promise<void> {
  let lastActivity = Date.now();
  let lastError = new Error("No GitHub stream heartbeat");
  const status = { down: false };
  let attempt = 0;
  let connection: AbortController | undefined;
  let connectionStarted = 0;
  const heartbeatTimeout = new Error("GitHub stream heartbeat timed out");
  const monitor = setInterval(() => {
    const elapsed = Date.now() - lastActivity;
    if (Date.now() - Math.max(lastActivity, connectionStarted) >= STALE_AFTER_MS)
      connection?.abort(heartbeatTimeout);
    if (elapsed >= DOWN_AFTER_MS && !status.down) {
      status.down = true;
      options.onDown(lastError);
    }
  }, 1000);
  const abort = () => connection?.abort(options.signal.reason);
  options.signal.addEventListener("abort", abort);
  try {
    while (!options.signal.aborted) {
      connection = new AbortController();
      connectionStarted = Date.now();
      const started = performance.now();
      let reason: "server-close" | "http-status" | "heartbeat-timeout" | "shutdown" | "error" =
        "server-close";
      let httpStatus: number | undefined;
      let closeError: Error | undefined;
      const url = new URL("/github/events/stream", options.url);
      const seq = options.getLastSeq();
      if (seq !== undefined) url.searchParams.set("after", String(seq));
      try {
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${options.token}`, Accept: "text/event-stream" },
          signal: connection.signal,
        });
        if (!response.ok) {
          httpStatus = response.status;
          throw new Error(`GitHub stream returned HTTP ${response.status}`);
        }
        if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream"))
          throw new Error("GitHub stream has an invalid content type");
        const touch = () => {
          lastActivity = Date.now();
          attempt = 0;
          if (status.down) {
            status.down = false;
            options.onRecovery();
          }
        };
        touch();
        await options.onConnected({
          allBranches: response.headers.get("x-workflow-run-branches") === "all",
        });
        await consumeStream(response, options, touch);
        if (isAborted(options.signal)) reason = "shutdown";
        else if (connection.signal.reason === heartbeatTimeout) {
          reason = "heartbeat-timeout";
          lastError = closeError = heartbeatTimeout;
        } else lastError = new Error("GitHub stream closed");
      } catch (error) {
        closeError = error instanceof Error ? error : new Error(String(error));
        if (isAborted(options.signal)) {
          reason = "shutdown";
        } else if (connection.signal.reason === heartbeatTimeout) {
          reason = "heartbeat-timeout";
          closeError = heartbeatTimeout;
        } else {
          reason = httpStatus === undefined ? "error" : "http-status";
        }
        if (!isAborted(options.signal)) lastError = closeError;
      } finally {
        console.error("CI broker receiver stream closed", {
          reason,
          lifetimeMs: Math.max(0, performance.now() - started),
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(closeError === undefined ? {} : { error: closeError.message }),
        });
        connection.abort();
        connection = undefined;
      }
      const wait = Math.min(1000 * 2 ** Math.min(attempt++, 5), 30_000);
      try {
        await delay(wait, undefined, { signal: options.signal });
      } catch {
        break;
      }
    }
  } finally {
    clearInterval(monitor);
    options.signal.removeEventListener("abort", abort);
  }
}

export interface BrokerClient {
  send(message: unknown): void;
}

/** A notice of a local service for the manager of a project. */
export interface ProjectNotice {
  /** Chosen by the sender; a repeat of an accepted one delivers nothing. */
  id: string;
  project: string;
  message: string;
}

export interface BrokerSocketOptions {
  path: string;
  onSubscribe(
    client: BrokerClient,
    projects: string[],
    deploy: boolean,
    session?: string,
  ): void | Promise<void>;
  /** One request about a "CI finished" message; the reply goes back on the same connection. */
  onNotice?(input: NoticeInput): Promise<NoticeReply>;
  /** Stores the notice durably before it resolves; the acknowledgement follows. */
  onProjectNotice?(notice: ProjectNotice): Promise<void>;
  onAck(client: BrokerClient, id: string): void | Promise<void>;
  onDeployResult?(
    client: BrokerClient,
    seq: number,
    message?: string,
    alarm?: string,
    status?: "failed" | "skipped",
  ): void | Promise<void>;
}

export interface BrokerSocket {
  sendCi(project: string, message: unknown): void;
  broadcastPush(message: unknown): void;
  sendDeploy(message: unknown): void;
  hasCiListener(project: string): boolean;
  sendSession(session: string, message: unknown): void;
  close(): Promise<void>;
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** A repository, commit or number goes into a GitHub route, so only their own characters pass. */
function noticeInput(
  value: Record<string, unknown>,
): value is Record<string, unknown> & NoticeInput {
  const { action, session, projects, repository, target } = value;
  if (action === "offers") return true;
  if (action !== "request" && action !== "status" && action !== "cancel") return false;
  if (typeof session !== "string" || !session || !strings(projects) || !record(target))
    return false;
  // A name of dots only would change the route.
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9_-]+\/(?!\.+$)[A-Za-z0-9._-]+$/.test(repository)
  )
    return false;
  if (typeof target.ref !== "string") return false;
  if (target.kind === "commit") return /^[0-9a-f]{40}$/.test(target.ref);
  return (target.kind === "pull" || target.kind === "run") && /^[1-9][0-9]{0,15}$/.test(target.ref);
}

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_NOTICE_BYTES = 4096;

const uuid = (value: unknown): value is string =>
  typeof value === "string" && LOWERCASE_UUID.test(value);

/** The notice of a `project-notice` request, or why the request is refused. */
function parseProjectNotice(value: Record<string, unknown>): ProjectNotice | string {
  const { id, project, message } = value;
  if (!uuid(id)) return "id is not a lowercase UUID";
  if (!uuid(project)) return "project is not a lowercase UUID";
  if (typeof message !== "string" || !message.trim()) return "message is blank or not a string";
  if (Buffer.byteLength(message) > MAX_NOTICE_BYTES)
    return `message is longer than ${MAX_NOTICE_BYTES} bytes`;
  return { id, project, message };
}

/** An invalid request is answered and keeps its connection, so the sender learns why. */
async function answerProjectNotice(
  value: Record<string, unknown>,
  accept: (notice: ProjectNotice) => Promise<void>,
): Promise<unknown> {
  const notice = parseProjectNotice(value);
  if (typeof notice === "string") {
    const id = typeof value.id === "string" ? value.id : null;
    return { type: "project-notice-refused", id, reason: notice };
  }
  await accept(notice);
  return { type: "project-notice-ack", id: notice.id };
}

/** Local newline-delimited JSON API. Clients subscribe with {type:'subscribe', projects:[...]}, then acknowledge CI messages by ID. */
export async function createBrokerSocket(options: BrokerSocketOptions): Promise<BrokerSocket> {
  const clients = new Map<
    Socket,
    {
      client: BrokerClient;
      projects: Set<string>;
      push: boolean;
      deploy: boolean;
      session?: string;
    }
  >();
  const server: Server = createServer((socket) => {
    const client: BrokerClient = {
      send: (message) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
      },
    };
    const state: NonNullable<ReturnType<typeof clients.get>> = {
      client,
      projects: new Set<string>(),
      push: false,
      deploy: false,
    };
    clients.set(socket, state);
    let buffer = "";
    let queue = Promise.resolve();
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        queue = queue
          .then(async () => {
            const message: unknown = JSON.parse(line);
            if (!record(message)) throw new Error("Invalid client message");
            if (
              message.type === "subscribe" &&
              (message.projects === undefined ||
                (Array.isArray(message.projects) &&
                  message.projects.every((p: unknown) => typeof p === "string"))) &&
              (message.events === undefined ||
                (Array.isArray(message.events) &&
                  message.events.every(
                    (event: unknown) => event === "push" || event === "deploy",
                  ))) &&
              (message.session === undefined || typeof message.session === "string")
            ) {
              state.session = message.session;
              state.projects = new Set(message.projects ?? []);
              state.push = Array.isArray(message.events) && message.events.includes("push");
              state.deploy = Array.isArray(message.events) && message.events.includes("deploy");
              await options.onSubscribe(client, [...state.projects], state.deploy, state.session);
            } else if (message.type === "ci-notice" && noticeInput(message) && options.onNotice) {
              client.send({ type: "ci-notice-reply", ...(await options.onNotice(message)) });
            } else if (message.type === "project-notice" && options.onProjectNotice) {
              client.send(await answerProjectNotice(message, options.onProjectNotice));
            } else if (
              message.type === "deploy-result" &&
              state.deploy &&
              sequence(message.seq) &&
              (message.message === undefined ||
                (typeof message.message === "string" && message.message.length <= 100_000)) &&
              (message.status === undefined ||
                message.status === "failed" ||
                message.status === "skipped") &&
              (message.alarm === undefined ||
                (typeof message.alarm === "string" && message.alarm.length <= 100_000)) &&
              options.onDeployResult
            ) {
              await options.onDeployResult(
                client,
                message.seq,
                message.message,
                message.alarm,
                message.status,
              );
            } else if (message.type === "ack" && typeof message.id === "string") {
              await options.onAck(client, message.id);
            } else throw new Error("Invalid client message");
          })
          .catch(() => {
            socket.destroy();
          });
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  let identity;
  try {
    identity = await lstat(options.path);
    await chmod(options.path, 0o600);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (identity) {
      try {
        const current = await lstat(options.path);
        if (current.ino === identity.ino && current.dev === identity.dev)
          await unlink(options.path);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT")
          throw new AggregateError(
            [error, cleanupError],
            "Failed to initialize and clean up broker socket",
            { cause: cleanupError },
          );
      }
    }
    throw error;
  }
  return {
    sendCi(project, message) {
      for (const { client, projects } of clients.values())
        if (projects.has(project)) client.send(message);
    },
    sendSession(session, message) {
      for (const state of clients.values())
        if (state.session === session) state.client.send(message);
    },
    hasCiListener(project) {
      return [...clients.values()].some(({ projects }) => projects.has(project));
    },
    broadcastPush(message) {
      for (const { client, push } of clients.values()) if (push) client.send(message);
    },
    sendDeploy(message) {
      for (const { client, deploy } of clients.values()) if (deploy) client.send(message);
    },
    async close() {
      for (const socket of clients.keys()) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      try {
        const current = await lstat(options.path);
        if (current.ino === identity.ino && current.dev === identity.dev)
          await unlink(options.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}
