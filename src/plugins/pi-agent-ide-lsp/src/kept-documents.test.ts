import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { runWithToolDeadline } from "pi-agent-resource";
import { LspClient } from "./lsp/client.ts";
import { KEPT_DOCUMENTS_MS } from "./lsp/document-leases.ts";
import { LspManager } from "./lsp/manager.ts";
import { LspServerRegistry } from "./lsp/registry.ts";
import { createLspSearchResolver } from "./search-resolver.ts";

/**
 * A search over a TypeScript server whose document traffic is recorded. `files` are what the next
 * search opens; a search is cut by leaving the server's symbol query unanswered.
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
  vi.spyOn(lsp, "filesContainingInScope").mockResolvedValue([]);
  vi.spyOn(lsp, "prepareWorkspaceSymbols").mockImplementation(
    async (_cwd, _scope, _accepts, signal) => {
      for (const name of files) await lsp.openClientFile(client, file(name), "typescript", signal);
      return [client];
    },
  );
  const resolver = createLspSearchResolver(
    async () => lsp,
    async (selection) => ({
      id: "LSP1",
      matches: selection.matches,
      complete: selection.complete,
    }),
  );
  const request = { query: "label", options: { lsp: { query: "label" } } };
  const run = async (signal?: AbortSignal) => {
    const result = await resolver.tryResolve(request, {
      cwd: workspace,
      ...(signal && { signal }),
    });
    if (result.kind !== "resolved") throw Error("search failed");
    return result.payload as { complete: boolean; resumable?: boolean };
  };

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
      return run();
    },
    async cut() {
      answering = false;
      const waiting = new Promise<void>((resolve) => (reached = resolve));
      const call = runWithToolDeadline(
        "lsp_search",
        "label",
        20_000,
        undefined,
        undefined,
        async (signal) => ({ content: [], details: await run(signal) }),
      );
      await waiting;
      // 3 s before the call's deadline.
      await vi.advanceTimersByTimeAsync(17_000);
      return (await call).details as Awaited<ReturnType<typeof run>>;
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

test("a search cut by its time budget leaves its documents open for the next one", async () => {
  const lsp = await fixture();

  await expect(lsp.cut()).resolves.toMatchObject({ complete: false, resumable: true });
  expect(lsp.traffic).toEqual(["didOpen a.ts", "didOpen b.ts"]);

  // The next search takes them over without opening them again and, being complete, closes them.
  lsp.traffic.length = 0;
  await expect(lsp.completed()).resolves.toMatchObject({ complete: true });
  expect(lsp.traffic).toEqual(["didClose a.ts", "didClose b.ts"]);
});

test("kept documents close when the delay after the last cut search ends", async () => {
  const lsp = await fixture();
  await lsp.cut();
  await vi.advanceTimersByTimeAsync(KEPT_DOCUMENTS_MS - 30_000);
  await lsp.cut();
  // Past the first cut's delay, which the second one restarted.
  await vi.advanceTimersByTimeAsync(KEPT_DOCUMENTS_MS - 1_000);
  expect(lsp.traffic).toEqual(["didOpen a.ts", "didOpen b.ts"]);

  await vi.advanceTimersByTimeAsync(1_000);

  expect(lsp.traffic.slice(2)).toEqual(["didClose a.ts", "didClose b.ts"]);
});

test("the next search publishes what changed in kept documents it does not open itself", async () => {
  const lsp = await fixture();
  await lsp.cut();
  lsp.traffic.length = 0;
  await writeFile(lsp.file("a.ts"), "const relabelled = 1;\n");
  await rm(lsp.file("b.ts"));
  lsp.opening(["c.ts"]);

  await lsp.completed();

  expect(lsp.traffic.toSorted()).toEqual([
    "didChange a.ts const relabelled = 1;",
    "didClose b.ts",
    "didClose c.ts",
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

test("completed and cancelled searches close their documents at once", async () => {
  const lsp = await fixture();
  const once = ["didOpen a.ts", "didOpen b.ts", "didClose a.ts", "didClose b.ts"];

  await lsp.completed();
  expect(lsp.traffic).toEqual(once);

  lsp.traffic.length = 0;
  await lsp.cancelled();
  expect(lsp.traffic).toEqual(once);
});

test("shutting a server down drops the delay of its kept documents", async () => {
  const lsp = await fixture();
  await lsp.cut();
  lsp.traffic.length = 0;

  await lsp.client.dispose();

  expect(vi.getTimerCount()).toBe(0);
  expect(lsp.client.keptDocuments).toEqual([]);
});
