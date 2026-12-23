import { readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readNearestLinearProject } from "pi-agent-ide/api/linear-project";
import { brokerSocketPath, CI_NOTICE_ENTRY, type CiNoticeClient } from "#github/ci-notice.ts";

const RECONNECT_DELAY_MS = 1_000;
// Stereo's individual startup waits are limited to 60 seconds; this is a
// mitigation with extra margin, not proof that its history checkpoint completed.
const STARTUP_GRACE_MS = 120_000;
const IDLE_RECHECK_MS = 1_000;
const MAX_FRAME_LENGTH = 1024 * 1024;
const CI_MESSAGE_TYPE = "github-ci-broker";

type CiEvent = {
  type: "ci";
  id: string;
  project: string;
  message: string;
  /** A "CI finished" message of this session's own request. */
  session?: string;
  address?: string;
};
type OpenNotices = {
  type: "ci-notice-open";
  requests: { address: string; sha: string; requestedAt: number }[];
};

export async function projectsIn(cwd: string): Promise<string[]> {
  let value: unknown;
  try {
    const binding = await readNearestLinearProject(cwd);
    if (!binding) return [];
    value = JSON.parse(binding.contents);
  } catch {
    return [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const binding = value as Record<string, unknown>;
  const channels: unknown[] = Array.isArray(binding.listen) ? binding.listen : [binding.listen];
  const candidates: unknown[] = channels.includes("ci")
    ? [binding.project, ...(Array.isArray(binding.projects) ? (binding.projects as unknown[]) : [])]
    : [];
  if (channels.includes("alarms")) candidates.push(":alarms");
  return [
    ...new Set(
      candidates
        .filter((project): project is string => typeof project === "string" && !!project.trim())
        .map((project) => project.trim()),
    ),
  ];
}

function parseEvent(line: string): CiEvent | OpenNotices | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const event = value as Record<string, unknown>;
  if (event.type === "ci-notice-open")
    return Array.isArray(event.requests)
      ? { type: event.type, requests: event.requests as OpenNotices["requests"] }
      : undefined;
  if (
    event.type !== "ci" ||
    typeof event.id !== "string" ||
    !event.id ||
    typeof event.project !== "string" ||
    typeof event.message !== "string"
  )
    return undefined;
  return event as CiEvent;
}

async function persistedIds(path: string | undefined): Promise<Set<string>> {
  if (!path) return new Set();
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    return new Set();
  }
  const ids = new Set<string>();
  for (const line of contents.split("\n")) {
    try {
      const entry: unknown = JSON.parse(line);
      if (
        !entry ||
        typeof entry !== "object" ||
        !("type" in entry) ||
        !("customType" in entry) ||
        !("details" in entry)
      )
        continue;
      const details = entry.details;
      if (
        entry.type === "custom_message" &&
        entry.customType === CI_MESSAGE_TYPE &&
        details &&
        typeof details === "object" &&
        "id" in details &&
        typeof details.id === "string"
      )
        ids.add(details.id);
    } catch {
      // A concurrent append can leave the last line incomplete while it is being read.
    }
  }
  return ids;
}

/** Subscribe a Pi session to broker CI messages: an opted-in manager folder for its projects, and
 * any session for the CI notices it asked for. */
export function connectCiListener(pi: ExtensionAPI, notices: CiNoticeClient): void {
  let socket: Socket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let ready = false;
  let schedule: (() => void) | undefined;

  function stop(): void {
    generation++;
    ready = false;
    schedule = undefined;
    if (reconnect) clearTimeout(reconnect);
    if (grace) clearTimeout(grace);
    reconnect = undefined;
    grace = undefined;
    socket?.destroy();
    socket = undefined;
    notices.listen = () => {};
  }

  pi.on("session_start", async (_event, ctx) => {
    stop();
    // Deliveries can only be acknowledged after persistence, and a one-shot run cannot be woken.
    if (!ctx.sessionManager.getSessionFile()) return;
    if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
    // Project messages go to the manager only: RPC clients must be the long-lived Herdr pane
    // rather than a subprocess inheriting its environment.
    const managed =
      process.env.HERDR_GUEST !== "1" &&
      (ctx.mode === "tui" || process.env.PI_HERDR_RPC_OWNER === String(process.ppid));
    const session = ctx.sessionManager.getSessionId();
    const current = generation;
    function checkIdle(): void {
      if (current !== generation || ready) return;
      if (ctx.isIdle() && !ctx.hasPendingMessages()) {
        ready = true;
        grace = undefined;
        schedule?.();
      } else {
        grace = setTimeout(checkIdle, IDLE_RECHECK_MS);
        grace.unref();
      }
    }
    grace = setTimeout(checkIdle, STARTUP_GRACE_MS);
    grace.unref();
    let projects: string[] = [];
    let connected = false;
    let found = false;
    const listen = () => {
      if (connected || !found || current !== generation) return;
      connected = true;
      connect();
    };
    let asked = ctx.sessionManager
      .getEntries()
      .some((entry) => entry.type === "custom" && entry.customType === CI_NOTICE_ENTRY);
    notices.listen = () => {
      asked = true;
      listen();
    };
    const socketPath = brokerSocketPath();
    // Session-scoped, not connection-scoped: reconnects can replay events while
    // Pi is still processing the follow-up from the previous connection.
    const pending = new Map<string, { event: CiEvent; sent: boolean }>();
    let work = Promise.resolve();
    schedule = () => {
      work = work
        .then(async () => {
          if (current !== generation) return;
          const ids = await persistedIds(ctx.sessionManager.getSessionFile());
          if (current !== generation) return;
          for (const [id, item] of pending) {
            if (ids.has(id)) {
              if (item.event.address) notices.done(item.event.address);
              if (socket && !socket.destroyed) {
                socket.write(`${JSON.stringify({ type: "ack", id })}\n`);
                pending.delete(id);
              }
            } else if (ready && !item.sent) {
              // Pi returns before the follow-up is persisted and can fail asynchronously.
              pi.sendMessage(
                {
                  customType: CI_MESSAGE_TYPE,
                  content: item.event.message,
                  display: true,
                  details: { id },
                },
                { triggerTurn: true, deliverAs: "followUp" },
              );
              item.sent = true;
            }
          }
        })
        .catch(() => {
          if (current === generation) socket?.destroy();
        });
    };

    function connect(): void {
      if (current !== generation) return;
      const connection = createConnection(socketPath);
      socket = connection;
      connection.setEncoding("utf8");
      connection.on("connect", () => {
        connection.write(`${JSON.stringify({ type: "subscribe", projects, session })}\n`);
        schedule?.();
      });
      let buffer = "";
      connection.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const event = parseEvent(line);
          if (!event) continue;
          if (event.type === "ci-notice-open") {
            notices.restore(event.requests);
            continue;
          }
          if (
            event.session === undefined
              ? !projects.includes(event.project)
              : event.session !== session
          )
            continue;
          if (!pending.has(event.id)) pending.set(event.id, { event, sent: false });
          schedule?.();
        }
        if (buffer.length > MAX_FRAME_LENGTH) connection.destroy();
      });
      connection.on("error", () => {});
      connection.on("close", () => {
        if (current !== generation) return;
        if (socket === connection) socket = undefined;
        reconnect = setTimeout(connect, RECONNECT_DELAY_MS);
        reconnect.unref();
      });
    }
    projects = managed ? await projectsIn(ctx.cwd) : [];
    found = true;
    if (projects.length > 0 || asked) listen();
  });
  // A completed first task permits delivery; the grace also wakes idle managers.
  pi.on("agent_end", async () => {
    ready = true;
    if (grace) clearTimeout(grace);
    grace = undefined;
    schedule?.();
  });
  // Extension message_end handlers run before Pi appends the entry. Defer the file check.
  pi.on("message_end", async () => {
    setImmediate(() => schedule?.());
  });
  pi.on("session_shutdown", async () => stop());
}
