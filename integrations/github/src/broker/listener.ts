import { readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readNearestLinearProject } from "pi-agent-ide/api/linear-project";

const RECONNECT_DELAY_MS = 1_000;
const MAX_FRAME_LENGTH = 1024 * 1024;
const CI_MESSAGE_TYPE = "github-ci-broker";

type CiEvent = { type: "ci"; id: string; project: string; message: string };

async function projectsIn(cwd: string): Promise<string[]> {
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

function parseEvent(line: string): CiEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const event = value as Record<string, unknown>;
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

/** Subscribe a Pi session in an opted-in manager folder to broker CI messages. */
export function connectCiListener(pi: ExtensionAPI): void {
  let socket: Socket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let checkPersisted: (() => void) | undefined;

  function stop(): void {
    generation++;
    if (reconnect) clearTimeout(reconnect);
    reconnect = undefined;
    checkPersisted = undefined;
    socket?.destroy();
    socket = undefined;
  }

  pi.on("session_start", async (_event, ctx) => {
    stop();
    // Deliveries can only be acknowledged after persistence; RPC clients must also
    // be the long-lived Herdr pane rather than a subprocess inheriting its environment.
    if (!ctx.sessionManager.getSessionFile()) return;
    if (
      ctx.mode !== "tui" &&
      !(ctx.mode === "rpc" && process.env.PI_HERDR_RPC_OWNER === String(process.ppid))
    )
      return;
    const current = generation;
    const projects = await projectsIn(ctx.cwd);
    if (current !== generation || projects.length === 0) return;
    const socketPath =
      process.env.PI_GITHUB_BROKER_SOCKET ||
      join(homedir(), ".local/state/pi-agent-github/broker.sock");

    function connect(): void {
      if (current !== generation) return;
      const connection = createConnection(socketPath);
      socket = connection;
      const pending = new Set<string>();
      let work = Promise.resolve();
      const enqueue = (fn: () => Promise<void>) => {
        work = work.then(fn).catch(() => {
          connection.destroy();
        });
      };
      const acknowledgePersisted = async () => {
        const ids = await persistedIds(ctx.sessionManager.getSessionFile());
        if (current !== generation || connection.destroyed) return;
        for (const id of pending) {
          if (!ids.has(id)) continue;
          connection.write(`${JSON.stringify({ type: "ack", id })}\n`);
          pending.delete(id);
        }
      };
      checkPersisted = () => enqueue(acknowledgePersisted);
      connection.setEncoding("utf8");
      connection.on("connect", () =>
        connection.write(`${JSON.stringify({ type: "subscribe", projects })}\n`),
      );
      let buffer = "";
      connection.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const event = parseEvent(line);
          if (!event || !projects.includes(event.project)) continue;
          enqueue(async () => {
            if (current !== generation || pending.has(event.id)) return;
            const ids = await persistedIds(ctx.sessionManager.getSessionFile());
            if (current !== generation || connection.destroyed) return;
            if (ids.has(event.id)) {
              connection.write(`${JSON.stringify({ type: "ack", id: event.id })}\n`);
              return;
            }
            pending.add(event.id);
            // Pi's send API returns before the queued follow-up is persisted, and can fail asynchronously.
            pi.sendMessage(
              {
                customType: CI_MESSAGE_TYPE,
                content: event.message,
                display: true,
                details: { id: event.id },
              },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          });
        }
        if (buffer.length > MAX_FRAME_LENGTH) connection.destroy();
      });
      connection.on("error", () => {});
      connection.on("close", () => {
        if (current !== generation) return;
        checkPersisted = undefined;
        reconnect = setTimeout(connect, RECONNECT_DELAY_MS);
        reconnect.unref();
      });
    }
    connect();
  });
  // Extension message_end handlers run before Pi appends the entry. Defer the file check.
  pi.on("message_end", async () => {
    setImmediate(() => checkPersisted?.());
  });
  pi.on("session_shutdown", async () => stop());
}
