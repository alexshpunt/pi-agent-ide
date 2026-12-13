import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const COMMAND = "herdr-reload-all-internal";

/** A local endpoint lets an orchestrator request a reload without starting a model turn. */
export function registerReloadAll(pi: ExtensionAPI): void {
  if (process.platform === "win32" || !process.env.HC_TERMINAL_ID || !process.getuid) return;
  const uid = process.getuid();
  let server: Server | undefined;
  let socketPath: string | undefined;
  let metadataPath: string | undefined;
  let context: ExtensionContext | undefined;
  let pending = false;
  let openPrompts = 0;
  let dispatching = false;
  let complete: ((result: { status: string; error?: string }) => void) | undefined;

  const dispatch = () => {
    if (dispatching) return;
    dispatching = true;
    pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
  };
  pi.registerCommand(COMMAND, {
    description: "Internal reload request from Herdr",
    async handler(_args, ctx) {
      dispatching = false;
      if (!pending) return;
      if (!ctx.isIdle() || openPrompts > 0) {
        complete?.({ status: "pending" });
        complete = undefined;
        return;
      }
      pending = false;
      const finish = complete;
      complete = undefined;
      try {
        await ctx.reload();
        finish?.({ status: "reloaded" });
      } catch (error) {
        finish?.({
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (pending && ctx.isIdle() && openPrompts === 0) dispatch();
  });
  pi.on("ui_prompt_start", () => {
    openPrompts++;
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    openPrompts = Math.max(0, openPrompts - 1);
    if (pending && ctx.isIdle() && openPrompts === 0) setImmediate(dispatch);
  });
  pi.on("session_start", async (_event, ctx) => {
    context = ctx;
    const root = path.join(tmpdir(), `pi-herdr-reload-${uid}`);
    try {
      await mkdir(root, { mode: 0o700, recursive: true });
      const info = await lstat(root);
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
        throw new Error(`Unsafe reload registry: ${root}`);
      const id = `${process.pid}-${randomBytes(8).toString("hex")}`;
      socketPath = path.join(root, `${id}.sock`);
      metadataPath = path.join(root, `${id}.json`);
      server = createServer((client: Socket) => {
        client.setEncoding("utf8");
        client.setTimeout(60_000, () => client.destroy());
        let input = "";
        client.on("error", () => {});
        client.on("data", (chunk: string) => {
          input += chunk;
          if (input.length > 1024) return client.destroy();
          if (!input.includes("\n")) return;
          client.removeAllListeners("data");
          if (input.trim() !== "reload")
            return client.end(
              JSON.stringify({ status: "failed", error: "Invalid request" }) + "\n",
            );
          if (pending || dispatching)
            return client.end(JSON.stringify({ status: "pending" }) + "\n");
          pending = true;
          if (!context?.isIdle() || openPrompts > 0)
            return client.end(JSON.stringify({ status: "pending" }) + "\n");
          complete = (result) => client.end(JSON.stringify(result) + "\n");
          dispatch();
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
  pi.on("session_shutdown", async () => {
    context = undefined;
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
