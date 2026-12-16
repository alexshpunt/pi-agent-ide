import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RestartAll } from "./restart-all.ts";

type ReloadReply = { status: string; diagnostics?: string[] };
type ReloadOutcome = {
  requestId: string;
  status: string;
  diagnostics?: string[];
};
type Result = { status: string; error?: string };
const state = globalThis as typeof globalThis & {
  __herdrReloadRequests?: Map<string, (result: Result) => void>;
  __herdrRestartState?: { queued: boolean };
};
const requests: Map<string, (result: Result) => void> = (state.__herdrReloadRequests ??= new Map<
  string,
  (result: Result) => void
>());

/** A local endpoint lets an orchestrator request a reload without starting a model turn. */
export function registerReloadAll(pi: ExtensionAPI): void {
  if (process.platform === "win32" || !process.env.HC_TERMINAL_ID || !process.getuid) return;
  const uid = process.getuid();
  let server: Server | undefined;
  let socketPath: string | undefined;
  let metadataPath: string | undefined;
  let restart: RestartAll | undefined;
  pi.events.on("pi-reload-self:outcome", (data: unknown) => {
    if (typeof data !== "object" || data === null) return;
    const outcome = data as ReloadOutcome;
    if (typeof outcome.requestId !== "string") return;
    const finish = requests.get(outcome.requestId);
    if (!finish) return;
    const error = outcome.diagnostics?.join("\n").slice(0, 3000);
    if (outcome.status === "reloaded") finish({ status: "reloaded" });
    else if (outcome.status === "blocked" || outcome.status === "cancelled")
      finish({ status: "failed", error: error || `Reload ${outcome.status}` });
  });

  pi.on("session_start", async (_event, ctx) => {
    const root = path.join(tmpdir(), `pi-herdr-reload-${uid}`);
    try {
      await mkdir(root, { mode: 0o700, recursive: true });
      const info = await lstat(root);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
        throw new Error(`Unsafe reload registry: ${root}`);
      const id = `${process.pid}-${randomBytes(8).toString("hex")}`;
      socketPath = path.join(root, `${id}.sock`);
      metadataPath = path.join(root, `${id}.json`);
      restart = new RestartAll(pi, ctx, root, (state.__herdrRestartState ??= { queued: false }));
      server = createServer((client: Socket) => {
        client.setEncoding("utf8");
        client.setTimeout(80_000, () => client.destroy());
        let input = "";
        client.on("error", () => {});
        client.on("data", (chunk: string) => {
          input += chunk;
          if (input.length > 1024) return client.destroy();
          if (!input.includes("\n")) return;
          client.removeAllListeners("data");
          if (input.trim() === "restart") {
            void restart?.request((result, sent) =>
              client.end(JSON.stringify(result) + "\n", sent),
            );
            return;
          }
          if (input.trim() !== "reload")
            return client.end(
              JSON.stringify({ status: "failed", error: "Invalid request" }) + "\n",
            );
          const receiver = { accepted: false };
          const requestId = randomUUID();
          let finished = false;
          const finish = (result: Result) => {
            if (finished) return;
            finished = true;
            requests.delete(requestId);
            clearTimeout(timer);
            client.end(JSON.stringify(result) + "\n");
          };
          const timer = setTimeout(
            () => finish({ status: "failed", error: "Reload outcome unknown: receiver timed out" }),
            75_000,
          );
          requests.set(requestId, finish);
          client.once("close", () => {
            clearTimeout(timer);
            requests.delete(requestId);
          });
          try {
            pi.events.emit("pi-reload-self:request", {
              requestId,
              accept: () => {
                receiver.accepted = true;
              },
              reply: (result: ReloadReply) => {
                const error = result.diagnostics?.join("\n").slice(0, 3000);
                if (result.status === "reloading") return;
                if (result.status === "pending") finish({ status: "pending" });
                else if (result.status === "busy")
                  finish({ status: "failed", error: error || "Reload receiver busy" });
                else if (result.status === "blocked")
                  finish({ status: "failed", error: error || "Reload blocked" });
                else finish({ status: "failed", error: "Invalid reload receiver response" });
              },
            });
            if (!receiver.accepted)
              finish({ status: "failed", error: "Safe reload receiver unavailable" });
          } catch (error) {
            finish({
              status: "failed",
              error: `Reload receiver error: ${error instanceof Error ? error.message : String(error)}`,
            });
          }
        });
      });
      const endpoint = server;
      const endpointPath = socketPath;
      await new Promise<void>((resolve, reject) => {
        endpoint.once("error", reject);
        endpoint.listen(endpointPath, () => {
          endpoint.off("error", reject);
          resolve();
        });
      });
      await chmod(endpointPath, 0o600);
      await writeFile(
        metadataPath,
        JSON.stringify({
          pid: process.pid,
          terminal: process.env.HC_TERMINAL_ID,
          socket: path.basename(socketPath),
        }),
        { mode: 0o600, flag: "wx" },
      );
    } catch (error) {
      ctx.ui.notify(
        `Herdr reload endpoint failed: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      server?.close();
    }
  });
  pi.on("ui_prompt_start", () => restart?.promptStarted());
  pi.on("ui_prompt_end", () => restart?.promptEnded());
  pi.on("session_shutdown", async () => {
    restart?.dispose();
    restart = undefined;
    server?.close();
    server = undefined;
    await Promise.all(
      [socketPath, metadataPath]
        .filter((p): p is string => !!p)
        .map((p) => unlink(p).catch(() => {})),
    );
    socketPath = metadataPath = undefined;
  });
}
