import { afterEach, expect, test, vi } from "vitest";
import { LspClient } from "./client.ts";
import { LspManager } from "./manager.ts";
import { LspServerRegistry } from "./registry.ts";
import { readLspFileGraph, readLspSymbolGraph } from "./code-views.ts";
import { requestCallHierarchy } from "./navigation.ts";
import { searchSymbols } from "./symbol-search.ts";

const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } };
const uri = "ssh://fixture/workspace/note.ts";
const item = { name: "label", kind: 14, uri, range, selectionRange: range };
function client(): LspClient {
  return new LspClient({
    serverId: "fixture",
    rootUri: "ssh://fixture/workspace",
    command: ["fixture"],
  });
}

test("missing symbol servers do not claim that a scoped search found no declarations", async () => {
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, "ssh://fixture/workspace"),
  );
  vi.spyOn(manager, "filesContainingInScope").mockResolvedValue([]);
  vi.spyOn(manager, "prepareWorkspaceSymbols").mockResolvedValue([]);
  await expect(
    searchSymbols("label", "ssh://fixture/workspace", 50, undefined, {}, manager),
  ).rejects.toThrow(/LSP symbol search is unavailable/u);
});
test("a search cancelled after its time ran out stays a cancellation", async () => {
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, "ssh://fixture/workspace"),
  );
  const budget = new AbortController();
  const caller = new AbortController();
  vi.spyOn(manager, "filesContainingInScope").mockResolvedValue([]);
  vi.spyOn(manager, "prepareWorkspaceSymbols").mockImplementation(async () => {
    // The time runs out, and the user cancels before the server's work has unwound.
    budget.abort();
    caller.abort(new Error("stopped by the user"));
    throw caller.signal.reason;
  });
  await expect(
    searchSymbols(
      "label",
      "ssh://fixture/workspace",
      50,
      caller.signal,
      { budget: budget.signal },
      manager,
    ),
  ).rejects.toThrow("stopped by the user");
});
test("graph cancellation reaches every language server request", async () => {
  const connection = client();
  const requests = vi
    .spyOn(connection, "sendRequest")
    .mockImplementation(async (method) =>
      method === "textDocument/documentSymbol" || method === "textDocument/prepareCallHierarchy"
        ? [item]
        : [],
    );
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, "ssh://fixture/workspace"),
  );
  vi.spyOn(manager, "openFile").mockResolvedValue({
    client: connection,
    uri,
    languageId: "typescript",
  });
  const controller = new AbortController();
  await readLspSymbolGraph(manager, uri, ["label"], "/controller", controller.signal);
  expect(requests.mock.calls.map(([method]) => method).sort()).toEqual(
    [
      "textDocument/documentSymbol",
      "textDocument/references",
      "textDocument/prepareCallHierarchy",
      "callHierarchy/incomingCalls",
      "callHierarchy/outgoingCalls",
    ].sort(),
  );
  for (const call of requests.mock.calls) expect(call[2]).toBe(controller.signal);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await LspManager.resetForTest();
});

test("a reference server failure is not reported as an empty graph", async () => {
  const connection = client();
  vi.spyOn(connection, "sendRequest")
    .mockResolvedValueOnce([item])
    .mockRejectedValueOnce(Object.assign(new Error("Owned reference failure"), { code: -32603 }))
    .mockResolvedValueOnce(null);
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, "ssh://fixture/workspace"),
  );
  vi.spyOn(manager, "openFile").mockResolvedValue({
    client: connection,
    uri,
    languageId: "typescript",
  });
  await expect(readLspSymbolGraph(manager, uri, ["label"], "/controller")).rejects.toThrow(
    "Owned reference failure",
  );
});

test("reference queries load the advertised TypeScript project before reading unopened references", async () => {
  const connection = client();
  vi.spyOn(connection, "supportsCommand").mockReturnValue(true);
  vi.spyOn(connection, "serverDocumentPath").mockReturnValue("/workspace/note.ts");
  const requests = vi
    .spyOn(connection, "sendRequest")
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce([{ uri, range }]);
  const signal = new AbortController().signal;
  const { requestReferences } = await import("./navigation.ts");
  expect(await requestReferences(connection, uri, range.start, signal)).toEqual([{ uri, range }]);
  expect(requests.mock.calls.map(([method]) => method)).toEqual([
    "workspace/executeCommand",
    "textDocument/references",
  ]);
  expect(requests.mock.calls[0]).toEqual([
    "workspace/executeCommand",
    {
      command: "typescript.tsserverRequest",
      arguments: [
        "projectInfo",
        { file: "/workspace/note.ts", needFileNameList: true },
        { isAsync: false, expectsResult: true },
      ],
    },
    signal,
  ]);
  expect(requests.mock.calls[1]?.[2]).toBe(signal);
});

test("a failed advertised project load cannot become a partial reference result", async () => {
  const connection = client();
  vi.spyOn(connection, "supportsCommand").mockReturnValue(true);
  vi.spyOn(connection, "serverDocumentPath").mockReturnValue("/workspace/note.ts");
  const requests = vi.spyOn(connection, "sendRequest").mockResolvedValue({ success: false });
  const { requestReferences } = await import("./navigation.ts");
  await expect(requestReferences(connection, uri, range.start)).rejects.toBeInstanceOf(Error);
  expect(requests).toHaveBeenCalledTimes(1);
});
test("an incoming call failure is reported instead of an empty graph", async () => {
  const connection = client();
  vi.spyOn(connection, "sendRequest")
    .mockResolvedValueOnce([item])
    .mockRejectedValueOnce(Object.assign(new Error("Owned incoming failure"), { code: -32603 }))
    .mockResolvedValueOnce([]);
  const result = requestCallHierarchy(connection, uri, range.start);
  await expect(result).rejects.toMatchObject({ message: "Owned incoming failure", code: -32603 });
});

test("a graph names the call directions the server does not implement", async () => {
  // clangd 18 implements incoming calls but answers outgoing calls with MethodNotFound.
  const caller = { ...item, name: "caller" };
  const connection = client();
  vi.spyOn(connection, "documentContent").mockReturnValue("label\n");
  vi.spyOn(connection, "sendRequest").mockImplementation(async (method) => {
    if (method === "callHierarchy/outgoingCalls")
      throw Object.assign(new Error("method not found"), { code: -32601 });
    if (method === "callHierarchy/incomingCalls") return [{ from: caller, fromRanges: [range] }];
    if (method === "textDocument/references") return [{ uri, range }];
    return [item];
  });
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, "ssh://fixture/workspace"),
  );
  vi.spyOn(manager, "openFile").mockResolvedValue({
    client: connection,
    uri,
    languageId: "typescript",
  });
  vi.spyOn(manager, "readSourceText").mockResolvedValue("label\n");

  const graph = await readLspSymbolGraph(manager, uri, ["label"], "/controller");
  expect(graph.complete).toBe(false);
  expect(graph.references.map((location) => location.range)).toEqual([range]);
  expect(graph.incoming.map((location) => location.range)).toEqual([range]);

  expect((await readLspFileGraph(manager, uri, "/controller")).complete).toBe(false);
});

test("a server without call hierarchy still returns references", async () => {
  const connection = client();
  vi.spyOn(connection, "sendRequest").mockImplementation(async (method) => {
    if (method === "textDocument/prepareCallHierarchy")
      throw Object.assign(new Error("method not found"), { code: -32601 });
    if (method === "textDocument/references") return [{ uri, range }];
    return [item];
  });
  expect(await requestCallHierarchy(connection, uri, range.start)).toEqual({
    items: [],
    incoming: [],
    outgoing: [],
    unsupported: ["incoming", "outgoing"],
  });
});
