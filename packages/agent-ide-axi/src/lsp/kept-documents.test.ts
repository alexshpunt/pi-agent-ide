import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { LspClient } from "#src/lsp/servers/client.ts";
import { KEPT_DOCUMENTS_MS } from "#src/lsp/servers/document-leases.ts";
import { LspManager } from "#src/lsp/servers/manager.ts";
import { LspServerRegistry } from "#src/lsp/servers/registry.ts";
import { LspRequests } from "./lsp-request.ts";

/**
 * Requests to a TypeScript server whose document traffic is recorded. `files` are what the next
 * request opens; a request is cancelled while the server's answer is outstanding.
 */
async function fixture() {
  await mkdir(".tmp/kept-documents", { recursive: true });
  const workspace = await mkdtemp(path.resolve(".tmp/kept-documents/run-"));
  onTestFinished(async () => {
    vi.useRealTimers();
    await LspManager.resetForTest();
    await rm(workspace, { recursive: true, force: true });
  });
  const file = (name: string) => path.join(workspace, name);
  for (const name of ["a.ts", "b.ts", "c.ts"]) await writeFile(file(name), "const label = 1;\n");

  const client = new LspClient({
    serverId: "fixture",
    rootUri: pathToFileURL(workspace).href,
    command: ["fixture"],
  });
  const traffic: string[] = [];
  vi.spyOn(client, "ready", "get").mockReturnValue(true);
  vi.spyOn(client, "hasWorkspaceSymbolCapability", "get").mockReturnValue(true);
  vi.spyOn(client, "supportsCommand").mockReturnValue(true);
  vi.spyOn(client, "sendNotification").mockImplementation((method, params) => {
    const sent = params as {
      textDocument: { uri: string };
      contentChanges?: { text: string }[];
    };
    const change = sent.contentChanges?.[0]?.text;
    traffic.push(
      `${method.replace("textDocument/", "")} ${path.basename(sent.textDocument.uri)}${change === undefined ? "" : ` ${change.trim()}`}`,
    );
  });
  let answering = true;
  let reached: (() => void) | undefined;
  vi.spyOn(client, "sendRequest").mockImplementation(async (method, _params, signal) => {
    if (answering) return method === "workspace/executeCommand" ? { success: true, body: [] } : [];
    return new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      reached?.();
    });
  });

  let files = ["a.ts", "b.ts"];
  const lsp = LspManager.init(LspServerRegistry.fromConfig({ version: 1, servers: {} }, workspace));
  vi.spyOn(lsp, "prepareWorkspaceSymbols").mockImplementation(
    async (_cwd, _scope, _accepts, signal) => {
      for (const name of files) await lsp.openClientFile(client, file(name), "typescript", signal);
      return [client];
    },
  );
  const requests = new LspRequests(async () => lsp);
  const run = (signal?: AbortSignal) =>
    requests.send({ method: "workspace/symbol", params: { query: "label" } }, workspace, signal);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    client,
    traffic,
    file,
    opening(next: string[]) {
      files = next;
    },
    async completed() {
      answering = true;
      await run();
    },
    async cancelled() {
      answering = false;
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      const user = new AbortController();
      const call = run(user.signal);
      await waiting;
      user.abort();
      await expect(call).rejects.toThrow(/abort|cancel/iu);
    },
  };
}

test("a request leaves its documents open, and the next one does not open them again", async () => {
  const lsp = await fixture();

  await lsp.completed();
  await lsp.completed();

  expect(lsp.traffic).toEqual(["didOpen a.ts", "didOpen b.ts"]);
});

test("kept documents close when the delay after the last request ends", async () => {
  const lsp = await fixture();
  await lsp.completed();
  await vi.advanceTimersByTimeAsync(KEPT_DOCUMENTS_MS - 30_000);
  await lsp.completed();
  // Past the first request's delay, which the second one restarted.
  await vi.advanceTimersByTimeAsync(KEPT_DOCUMENTS_MS - 1_000);
  expect(lsp.traffic).toEqual(["didOpen a.ts", "didOpen b.ts"]);

  await vi.advanceTimersByTimeAsync(1_000);

  expect(lsp.traffic.slice(2)).toEqual(["didClose a.ts", "didClose b.ts"]);
});

test("the next request publishes what changed in kept documents it does not open itself", async () => {
  const lsp = await fixture();
  await lsp.completed();
  lsp.traffic.length = 0;
  await writeFile(lsp.file("a.ts"), "const relabelled = 1;\n");
  await rm(lsp.file("b.ts"));
  lsp.opening(["c.ts"]);

  await lsp.completed();

  expect(lsp.traffic.toSorted()).toEqual([
    "didChange a.ts const relabelled = 1;",
    "didClose b.ts",
    "didOpen c.ts",
  ]);
});

test("documents of a remote workspace are not kept: their files cannot be watched", async () => {
  const lsp = await fixture();
  const release = vi.fn();
  const uri = "file:///remote/a.ts";

  lsp.client.keepDocuments(new Map([[uri, { source: "ssh://box/remote/a.ts", release }]]), 1000);

  expect(release).toHaveBeenCalledOnce();
  expect(lsp.client.keptDocuments).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a cancelled request closes its documents at once", async () => {
  const lsp = await fixture();

  await lsp.cancelled();

  expect(lsp.traffic).toEqual(["didOpen a.ts", "didOpen b.ts", "didClose a.ts", "didClose b.ts"]);
});

test("shutting a server down drops the delay of its kept documents", async () => {
  const lsp = await fixture();
  await lsp.completed();
  lsp.traffic.length = 0;

  await lsp.client.dispose();

  expect(vi.getTimerCount()).toBe(0);
  expect(lsp.client.keptDocuments).toEqual([]);
});
