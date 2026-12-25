import { createConnection } from "node:net";

/**
 * Core RPC calls used by Herdr helpers for attendance and working-document state.
 * A failed or absent Core is harmless: every caller treats state as unavailable.
 */
export const ATTENDANCE_ID_LABEL = "herdr.attendance-id";
export const ATTENDANCE_REQUEST_LABEL = "herdr.attendance-request";
export const WORKING_DOCUMENT_LABEL = "herdr.working-document";

type RpcReply = { id?: number; result?: unknown; error?: { message?: unknown; code?: unknown } };

export function coreCall(
  endpoint: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 2500,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    let settled = false;
    let buffer = "";
    const finish = (error: unknown, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== undefined) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("Core RPC timed out")), timeoutMs);
    timer.unref();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          const reply = JSON.parse(line) as RpcReply;
          if (reply.id !== 1) continue;
          if (reply.error)
            finish(
              new Error(
                typeof reply.error.message === "string" ? reply.error.message : "Core RPC failed",
              ),
            );
          else finish(undefined, reply.result);
        } catch {
          finish(new Error("Invalid Core RPC reply"));
        }
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () => {
      if (!settled) finish(new Error("Core RPC closed"));
    });
  });
}

function labelsObject(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.every(([, label]) => typeof label === "string")) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

export async function terminalLabels(
  endpoint: string,
  terminal: string,
  timeoutMs = 800,
): Promise<Record<string, string> | undefined> {
  const result = await coreCall(
    endpoint,
    "terminal.get",
    { terminal, fields: ["labels"] },
    timeoutMs,
  );
  if (!result || typeof result !== "object") return undefined;
  return labelsObject((result as { labels?: unknown }).labels) ?? {};
}

export async function setTerminalLabels(
  endpoint: string,
  terminal: string,
  labels: Record<string, string>,
): Promise<void> {
  await coreCall(endpoint, "terminal.label", { terminal, labels });
}
