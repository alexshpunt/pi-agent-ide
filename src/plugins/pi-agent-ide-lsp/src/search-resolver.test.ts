import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { ResultTargetStore, runWithToolDeadline } from "pi-agent-resource";
import type { SearchRequest, SearchSelectionRegistration } from "pi-agent-search/api/search";
import { SearchSessionStore } from "pi-agent-search-text/search-session";
import { LspClient } from "./lsp/client.ts";
import { coverageNotes } from "./lsp/clang-coverage.ts";
import { LspManager } from "./lsp/manager.ts";
import { NAVIGATION_TIMEOUT_MS } from "./lsp/navigation.ts";
import { LspServerRegistry } from "./lsp/registry.ts";
import { createLspSearchResolver, type LspSearchBackend } from "./search-resolver.ts";

const cwd = path.resolve("/workspace");
const manager = LspManager.init(LspServerRegistry.fromConfig({ version: 1, servers: {} }, cwd));
const backend = {
  resolveLspDeclaration: vi.fn<LspSearchBackend["resolveLspDeclaration"]>(),
  readLspFileGraph: vi.fn<LspSearchBackend["readLspFileGraph"]>(),
  readLspSymbolGraph: vi.fn<LspSearchBackend["readLspSymbolGraph"]>(),
  searchSymbols: vi.fn<LspSearchBackend["searchSymbols"]>(),
};
let registered: SearchSelectionRegistration | undefined;
const resolver = createLspSearchResolver(
  async () => manager,
  async (selection) => {
    registered = selection;
    return { id: "LSP1", matches: selection.matches, complete: selection.complete };
  },
  backend,
);
const request = (
  lsp: Record<string, unknown>,
  extra: Partial<SearchRequest> = {},
): SearchRequest => ({
  query: "label",
  options: { lsp },
  ...extra,
});

afterEach(async () => {
  // Also drops queued answers a test did not consume, so they cannot reach the next test.
  vi.resetAllMocks();
  registered = undefined;
});

test("leaves requests without lsp options to other resolvers", async () => {
  await expect(resolver.tryResolve({ query: "label" }, { cwd })).resolves.toEqual({
    kind: "not-handled",
  });
});

test("rejects requests that combine or omit modes", async () => {
  for (const lsp of [{}, { query: "a", calls: "a.ts" }]) {
    const result = await resolver.tryResolve(request(lsp), { cwd });
    expect(result.kind).toBe("failed");
  }
});

test.each([
  { calls: "main.cpp#target(int)" },
  { query: "target", references: true },
  { declaration: "main.cpp#target(int)" },
])("a stalled navigation search reports a timeout and registers no selection (%j)", async (lsp) => {
  vi.useFakeTimers();
  try {
    const stall = (signal: AbortSignal | undefined): Promise<never> =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    backend.readLspSymbolGraph.mockImplementation((_manager, _file, _selector, _cwd, signal) =>
      stall(signal),
    );
    backend.searchSymbols.mockImplementation((_query, _cwd, _limit, signal) => stall(signal));
    backend.resolveLspDeclaration.mockImplementation((_manager, _file, _selector, _cwd, signal) =>
      stall(signal),
    );
    const result = resolver.tryResolve(request(lsp), { cwd });
    const outcome = Promise.resolve(result).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(NAVIGATION_TIMEOUT_MS);
    expect(await Promise.race([outcome, Promise.resolve(undefined)])).toMatchObject({
      code: "LSP_NAVIGATION_TIMEOUT",
    });
    expect(registered).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

test("returns a declaration as an exact selection that refreshes from the server", async () => {
  const source = path.join(cwd, "app.ts");
  const content = "const a = 1;\r\nclass App {\r\n  start() {}\r\n}\r\n";
  backend.resolveLspDeclaration.mockResolvedValue({
    source,
    content,
    range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
    selectionRange: { start: { line: 1, character: 6 }, end: { line: 1, character: 9 } },
  });

  const result = await resolver.tryResolve(request({ declaration: "app.ts#App" }), { cwd });

  expect(result.kind).toBe("resolved");
  expect(backend.resolveLspDeclaration).toHaveBeenCalledWith(
    manager,
    source,
    ["App"],
    cwd,
    expect.any(AbortSignal),
  );
  expect(registered?.matches).toEqual([
    {
      source,
      lineNumber: 2,
      startColumn: 0,
      endLineNumber: 5,
      endColumn: 0,
      matchedText: "class App {\r\n  start() {}\r\n}\r\n",
      // Only LF ends a line: a CRLF line's text keeps its CR.
      lineText: "class App {\r",
    },
  ]);
  if (result.kind !== "resolved") return;
  const formatted = await resolver.format(result.payload, { cwd });
  const text = formatted.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  expect(text).toContain("SEARCH#LSP1:1:match app.ts:2-4 declaration app.ts#App");
  expect(text).toContain("  start() {}");
  await expect(registered?.refresh()).resolves.toMatchObject({ complete: true });
  expect(backend.resolveLspDeclaration).toHaveBeenCalledTimes(2);
});

test("ends a declaration on the last line of a file without a final line break", async () => {
  const source = path.join(cwd, "tail.ts");
  backend.resolveLspDeclaration.mockResolvedValue({
    source,
    content: "const a = 1;\nexport function tail() {}",
    range: { start: { line: 1, character: 7 }, end: { line: 1, character: 25 } },
    selectionRange: { start: { line: 1, character: 16 }, end: { line: 1, character: 20 } },
  });

  await resolver.tryResolve(request({ declaration: "tail.ts#tail" }), { cwd });

  expect(registered?.matches).toEqual([
    {
      source,
      lineNumber: 2,
      startColumn: 0,
      endColumn: 25,
      matchedText: "export function tail() {}",
      lineText: "export function tail() {}",
    },
  ]);
});

test("requires a selector for declarations", async () => {
  await expect(resolver.tryResolve(request({ declaration: "app.ts" }), { cwd })).rejects.toThrow(
    "declaration requires file#selector",
  );
});

test("registers a call graph's references, callers and callees as selections", async () => {
  const source = path.join(cwd, "app.ts");
  const content = [
    "function save() {",
    "  validate();",
    "}",
    "function submit() {",
    "  save();",
    "}",
    "function validate() {}",
    "",
  ].join("\n");
  const range = (line: number, from: number, endLine: number, to: number) => ({
    start: { line, character: from },
    end: { line: endLine, character: to },
  });
  const graph = {
    text: "## graph: save",
    references: [
      { source, range: range(0, 9, 0, 13) },
      { source, range: range(4, 2, 4, 6) },
    ],
    incoming: [{ source, range: range(3, 0, 5, 1) }],
    outgoing: [{ source, range: range(6, 0, 6, 22) }],
    complete: true,
    contents: new Map([[source, content]]),
    missing: [],
  };
  backend.readLspSymbolGraph.mockResolvedValue(graph);
  backend.readLspFileGraph.mockResolvedValue(graph);
  const selections: SearchSelectionRegistration[] = [];
  const graphs = createLspSearchResolver(
    async () => manager,
    async (selection) => {
      selections.push(selection);
      const list = `RESULT#list-${String(selections.length)}`;
      return {
        id: `LSP${String(selections.length)}`,
        target: list,
        matchTargets: selection.matches.map((_, index) => `${list}-${String(index)}`),
        matches: selection.matches,
        complete: selection.complete,
      };
    },
    backend,
  );

  const symbol = await graphs.tryResolve(request({ calls: "app.ts#save" }), { cwd });

  expect(backend.readLspSymbolGraph).toHaveBeenCalledWith(
    manager,
    source,
    ["save"],
    cwd,
    expect.any(AbortSignal),
  );
  // References exactly; each caller and callee as its whole declaration.
  expect(
    selections.map((selection) => selection.matches.map((match) => match.matchedText)),
  ).toEqual([
    ["save", "save"],
    ["function submit() {\n  save();\n}\n"],
    ["function validate() {}\n"],
  ]);
  if (symbol.kind !== "resolved") throw Error("calls failed");
  expect(graphs.toScriptData?.(symbol.payload, {})).toMatchObject({
    kind: "custom",
    resolverId: "lsp",
    value: {
      target: "RESULT#list-1",
      complete: true,
      matches: { matches: [{ target: "RESULT#list-1-0" }, { target: "RESULT#list-1-1" }] },
      incoming: { matches: [{ target: "RESULT#list-2-0", range: { startLine: 4 } }] },
      outgoing: { matches: [{ target: "RESULT#list-3-0", range: { startLine: 7 } }] },
    },
  });
  // A direct call still shows the graph text.
  const formatted = await graphs.format(symbol.payload, { cwd });
  expect(formatted.content).toEqual([{ type: "text", text: "## graph: save" }]);
  // A refresh takes the graph again and keeps each list to its own places.
  await expect(selections[1]?.refresh()).resolves.toMatchObject({
    matches: [{ matchedText: "function submit() {\n  save();\n}\n" }],
  });
  expect(backend.readLspSymbolGraph).toHaveBeenCalledTimes(2);

  await graphs.tryResolve(request({ calls: "app.ts" }), { cwd });
  expect(backend.readLspFileGraph).toHaveBeenCalledWith(
    manager,
    source,
    cwd,
    expect.any(AbortSignal),
  );
});

test("names the deleted files whose places a symbol search left out", async () => {
  const copy = path.join(cwd, "src", "copy.ts");
  backend.searchSymbols.mockResolvedValue({
    hits: [],
    contents: new Map(),
    complete: true,
    missing: [copy],
  });

  const result = await resolver.tryResolve(request({ query: "label" }), { cwd });

  if (result.kind !== "resolved") throw Error("search failed");
  expect(result.payload).toMatchObject({ complete: true, missing: [copy] });
  const formatted = await resolver.format(result.payload, { cwd });
  const text = formatted.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  expect(text).toContain("src/copy.ts");
});

test("follows references only when requested", async () => {
  backend.searchSymbols.mockResolvedValue({ hits: [], contents: new Map(), complete: true });

  await resolver.tryResolve(request({ query: "label" }, { path: "src" }), { cwd });
  await resolver.tryResolve(request({ query: "label", references: true }, { path: "src" }), {
    cwd,
  });

  const scopes: unknown[] = backend.searchSymbols.mock.calls.map((call) => call[4]);
  const src = path.resolve(cwd, "src");
  // Following references has its own time limit, so that search is told when to stop.
  expect(scopes).toEqual([
    { path: src },
    { path: src, navigation: "references", budget: expect.any(AbortSignal) as AbortSignal },
  ]);
});

test("a path names the same folder to a server whose workspace is elsewhere", async () => {
  backend.searchSymbols.mockResolvedValue({ hits: [], contents: new Map(), complete: true });

  const other = path.resolve("/other");
  const fromSession = path.relative(cwd, other);

  await resolver.tryResolve(request({ query: "label" }, { path: path.join(fromSession, "src") }), {
    cwd,
  });
  await resolver.tryResolve(
    request({ query: "label" }, { paths: [fromSession, "ssh://box/project"] }),
    { cwd },
  );

  const remote = path.posix.relative("/session", "/other/src");
  await resolver.tryResolve(request({ query: "label" }, { path: remote }), {
    cwd: "ssh://box/session",
  });

  const scopes: unknown[] = backend.searchSymbols.mock.calls.map((call) => call[4]);
  expect(scopes).toEqual([
    { path: path.join(other, "src") },
    { paths: [other, "ssh://box/project"] },
    { path: "ssh://box/other/src" },
  ]);
});

test("a result-scoped symbol search survives a write to its file while the server answers", async () => {
  await mkdir(".tmp/lsp-search-resolver", { recursive: true });
  const directory = await mkdtemp(path.resolve(".tmp/lsp-search-resolver/case-"));
  try {
    const source = path.join(directory, "app.ts");
    const content = "const label = 1;\n";
    await writeFile(source, content);
    const scope = {
      complete: true,
      targets: [
        {
          source,
          expectedContent: content,
          ranges: [{ start: { lineNumber: 1, column: 0 }, end: { lineNumber: 1, column: 16 } }],
        },
      ],
    };
    backend.searchSymbols.mockImplementation(async () => {
      // Another session writes elsewhere in the file before the server's answer arrives.
      await writeFile(source, `// peer\n${content}`);
      return { hits: [], contents: new Map(), complete: true };
    });

    const result = await resolver.tryResolve(request({ query: "label" }), { cwd, scope });

    expect(result.kind).toBe("resolved");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** A search session that refuses the first registration, like a file written in between. */
function resolverWithOneChangedRegistration() {
  const sessions: SearchSelectionRegistration[] = [];
  let refused = false;
  const changing = createLspSearchResolver(
    async () => manager,
    async (selection) => {
      if (!refused) {
        refused = true;
        throw Object.assign(
          new Error(
            "Search result in /workspace/app.ts changed before its anchors were registered.",
          ),
          { name: "SearchSnapshotChangedError" },
        );
      }
      sessions.push(selection);
      return { id: "LSP2", matches: selection.matches, complete: selection.complete };
    },
    backend,
  );
  return { changing, sessions };
}

test("searches again when the file changes before a symbol search registers its anchors", async () => {
  const source = path.join(cwd, "app.ts");
  const hit = (lineNumber: number) => ({
    source,
    lineNumber,
    startColumn: 6,
    endColumn: 11,
    matchedText: "label",
    lineText: "const label = 1;",
    role: "definition" as const,
    symbol: {
      id: "label",
      name: "label",
      kind: "variable",
      source,
      range: { startLine: lineNumber, startColumn: 6, endLine: lineNumber, endColumn: 11 },
    },
  });
  backend.searchSymbols
    .mockResolvedValueOnce({ hits: [hit(1)], contents: new Map(), complete: true })
    .mockResolvedValueOnce({ hits: [hit(2)], contents: new Map(), complete: true });
  const { changing, sessions } = resolverWithOneChangedRegistration();

  const result = await changing.tryResolve(request({ query: "label" }), { cwd });

  expect(result.kind).toBe("resolved");
  expect(backend.searchSymbols).toHaveBeenCalledTimes(2);
  expect(sessions.map((session) => session.matches)).toEqual([[hit(2)]]);
});

test("resolves a declaration again when the file changes before its anchor is registered", async () => {
  const source = path.join(cwd, "app.ts");
  backend.resolveLspDeclaration
    .mockResolvedValueOnce({
      source,
      content: "class App {}\n",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
    })
    .mockResolvedValueOnce({
      source,
      content: "// peer\nclass App {}\n",
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 12 } },
      selectionRange: { start: { line: 1, character: 6 }, end: { line: 1, character: 9 } },
    });
  const { changing, sessions } = resolverWithOneChangedRegistration();

  const result = await changing.tryResolve(request({ declaration: "app.ts#App" }), { cwd });

  expect(result.kind).toBe("resolved");
  expect(sessions.map((session) => session.matches)).toMatchObject([
    [{ lineNumber: 2, matchedText: "App" }],
    [{ lineNumber: 2, matchedText: "class App {}\n" }],
  ]);
});

test("a declaration anchor registers from the text the declaration was found in while another session writes the file", async () => {
  await mkdir(".tmp/lsp-search-resolver", { recursive: true });
  const workspace = await mkdtemp(path.resolve(".tmp/lsp-search-resolver/declaration-"));
  onTestFinished(() => rm(workspace, { recursive: true, force: true }));
  const source = path.join(workspace, "app.ts");
  const content = "const a = 1;\nclass App {}\n";
  await writeFile(source, content);
  // The server finds the declaration in the file as it is when asked.
  backend.resolveLspDeclaration.mockImplementation(async () => {
    const found = await readFile(source, "utf8");
    const line = found.split("\n").indexOf("class App {}");
    return {
      source,
      content: found,
      range: { start: { line, character: 0 }, end: { line, character: 12 } },
      selectionRange: { start: { line, character: 6 }, end: { line, character: 9 } },
    };
  });
  const targets = new ResultTargetStore();
  const sessions = new SearchSessionStore(undefined, targets, (file) => readFile(file, "utf8"));
  let writes = 0;
  let selected: SearchSelectionRegistration | undefined;
  const resolving = createLspSearchResolver(
    async () => manager,
    async (selection, context) => {
      // Another session inserts a line at the top of the file after the server answered and
      // before the anchor registers; the declaration keeps its text and only moves down.
      writes += 1;
      await writeFile(source, `${"// peer\n".repeat(writes)}${content}`);
      selected = selection;
      return sessions.register(
        selection.request.query,
        selection.matches,
        selection.complete,
        context.cwd,
        context.signal,
        selection.request,
        selection.refresh,
        undefined,
        context.environment,
        selection.contents,
      );
    },
    backend,
  );

  const result = await resolving.tryResolve(request({ declaration: "app.ts#App" }), {
    cwd: workspace,
  });

  if (result.kind !== "resolved") throw Error("declaration failed");
  // One server lookup and two registrations: no second read of the file disagreed with it.
  expect(backend.resolveLspDeclaration).toHaveBeenCalledTimes(1);
  expect(writes).toBe(2);
  const data = resolving.toScriptData?.(result.payload, {}) as {
    matches: { target?: string; matchedText?: string }[];
  };
  expect(data.matches.map((match) => match.matchedText)).toEqual(["class App {}\n"]);
  // The anchor describes the file as it is now, with the declaration where the writer moved it.
  const anchored = targets.resolve(data.matches[0]?.target, workspace);
  expect(anchored.targets[0]?.expectedContent).toBe(await readFile(source, "utf8"));
  expect(anchored.targets[0]?.ranges).toEqual([
    { start: { lineNumber: 4, column: 0 }, end: { lineNumber: 5, column: 0 } },
  ]);
  await targets.verify(anchored);
  // A refresh also returns the text it found the declaration in.
  const refreshed = await selected?.refresh();
  expect(refreshed?.contents?.get(source)).toBe(await readFile(source, "utf8"));
  expect(refreshed?.matches.map((match) => match.lineNumber)).toEqual([4]);
});

// A server that never answers one request, past the time the call has.
test.each([
  { stuck: "textDocument/references", references: false, found: [1] },
  { stuck: "textDocument/references", references: true, found: [1] },
  { stuck: "projects", references: false, found: [1] },
])(
  "returns what it found before the call's deadline when $stuck does not answer (references=$references)",
  async ({ stuck, references, found }) => {
    await mkdir(".tmp/lsp-search-resolver", { recursive: true });
    const workspace = await mkdtemp(path.resolve(".tmp/lsp-search-resolver/slow-"));
    onTestFinished(async () => {
      vi.useRealTimers();
      await LspManager.resetForTest();
      await rm(workspace, { recursive: true, force: true });
    });
    const source = path.join(workspace, "app.ts");
    await writeFile(source, "const label = 1;\nlabel;\n");
    const uri = pathToFileURL(source).href;
    const declared = {
      start: { line: 0, character: 6 },
      end: { line: 0, character: 11 },
    };
    let reached: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    const hang = (signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        reached?.();
      });
    const client = new LspClient({
      serverId: "fixture",
      rootUri: pathToFileURL(workspace).href,
      command: ["fixture"],
    });
    vi.spyOn(client, "hasWorkspaceSymbolCapability", "get").mockReturnValue(true);
    vi.spyOn(client, "sendRequest").mockImplementation(async (method, _params, signal) => {
      if (method === stuck) return hang(signal);
      if (method === "workspace/symbol")
        return [{ name: "label", kind: 13, location: { uri, range: declared } }];
      if (method === "textDocument/documentSymbol")
        return [{ name: "label", kind: 13, range: declared, selectionRange: declared }];
      throw Error(`Unexpected request ${method}`);
    });
    const lsp = LspManager.init(
      LspServerRegistry.fromConfig({ version: 1, servers: {} }, workspace),
    );
    vi.spyOn(lsp, "prepareWorkspaceSymbols").mockImplementation(
      async (_cwd, _scope, _accepts, signal) => (stuck === "projects" ? hang(signal) : [client]),
    );
    vi.spyOn(lsp, "filesContainingInScope").mockResolvedValue([source]);
    vi.spyOn(lsp, "openFile").mockResolvedValue({ client, uri, languageId: "typescript" });
    const targets = new ResultTargetStore();
    const sessions = new SearchSessionStore(undefined, targets, (file) => readFile(file, "utf8"));
    const searching = createLspSearchResolver(
      async () => lsp,
      async (selection, context) =>
        sessions.register(
          selection.request.query,
          selection.matches,
          selection.complete,
          context.cwd,
          context.signal,
          selection.request,
          selection.refresh,
          undefined,
          context.environment,
          selection.contents,
        ),
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = runWithToolDeadline(
      "lsp_search",
      "label",
      20_000,
      undefined,
      undefined,
      async (signal) => {
        const context = { cwd: workspace, signal };
        const result = await searching.tryResolve(request({ query: "label", references }), context);
        if (result.kind !== "resolved") throw Error("search failed");
        const data = searching.toScriptData?.(result.payload, {});
        const formatted = await searching.format(result.payload, context);
        return { ...formatted, details: { data } };
      },
    );
    await waiting;
    // 3 s before the call's deadline: 20 s for a lookup, 15 s when it follows references.
    await vi.advanceTimersByTimeAsync(references ? 12_000 : 17_000);

    const answered = await call;
    const { data } = answered.details as {
      data: { complete: boolean; notices: string[]; matches: { range: { startLine: number } }[] };
    };
    expect(answered.isError).toBeFalsy();
    expect(data.matches.map((match) => match.range.startLine)).toEqual(found);
    expect(data.complete).toBe(false);
    expect(data.notices).toHaveLength(1);
    const text = JSON.stringify(answered.content);
    expect(text).toContain(data.notices[0]);
    expect(text).not.toContain(":all:match");
  },
);

test("a cancelled search stays a cancellation", async () => {
  await mkdir(".tmp/lsp-search-resolver", { recursive: true });
  const workspace = await mkdtemp(path.resolve(".tmp/lsp-search-resolver/cancel-"));
  onTestFinished(async () => {
    await LspManager.resetForTest();
    await rm(workspace, { recursive: true, force: true });
  });
  const lsp = LspManager.init(LspServerRegistry.fromConfig({ version: 1, servers: {} }, workspace));
  const caller = new AbortController();
  vi.spyOn(lsp, "filesContainingInScope").mockResolvedValue([]);
  vi.spyOn(lsp, "prepareWorkspaceSymbols").mockImplementation(async () => {
    caller.abort(new Error("stopped by the user"));
    throw caller.signal.reason;
  });
  const searching = createLspSearchResolver(
    async () => lsp,
    async () => {
      throw Error("nothing to register");
    },
  );
  await expect(
    searching.tryResolve(request({ query: "label" }), { cwd: workspace, signal: caller.signal }),
  ).rejects.toThrow("stopped by the user");
});

test("symbol anchors register from the text the hits were mapped onto while another session writes the file", async () => {
  await mkdir(".tmp/lsp-search-resolver", { recursive: true });
  const workspace = await mkdtemp(path.resolve(".tmp/lsp-search-resolver/writer-"));
  onTestFinished(async () => {
    await LspManager.resetForTest();
    await rm(workspace, { recursive: true, force: true });
  });
  const source = path.join(workspace, "app.ts");
  const content = "const label = 1;\nlabel;\n";
  await writeFile(source, content);
  const uri = pathToFileURL(source).href;
  // The server answers for the file as it is when asked, below the lines the writer inserted.
  const at = async (line: number, from: number, to: number) => {
    const shift = (await readFile(source, "utf8")).split("\n").indexOf("const label = 1;");
    return {
      uri,
      range: {
        start: { line: line + shift, character: from },
        end: { line: line + shift, character: to },
      },
    };
  };
  const client = new LspClient({
    serverId: "fixture",
    rootUri: pathToFileURL(workspace).href,
    command: ["fixture"],
  });
  vi.spyOn(client, "sendRequest").mockImplementation(async (method) => {
    if (method === "workspace/symbol")
      return [{ name: "label", kind: 13, location: await at(0, 6, 11) }];
    if (method === "textDocument/documentSymbol") return [];
    if (method === "textDocument/references") return [await at(0, 6, 11), await at(1, 0, 5)];
    throw Error(`Unexpected request ${method}`);
  });
  const lsp = LspManager.init(LspServerRegistry.fromConfig({ version: 1, servers: {} }, workspace));
  const searches = vi.spyOn(lsp, "prepareWorkspaceSymbols").mockResolvedValue([client]);
  vi.spyOn(lsp, "openFile").mockResolvedValue({ client, uri, languageId: "typescript" });
  const targets = new ResultTargetStore();
  const sessions = new SearchSessionStore(undefined, targets, (file) => readFile(file, "utf8"));
  let writes = 0;
  let selected: SearchSelectionRegistration | undefined;
  const searching = createLspSearchResolver(
    async () => lsp,
    async (selection, context) => {
      // Another session inserts a line at the top of the file after the server answered and
      // before the anchors register; the lines of the hits keep their text and only move down.
      writes += 1;
      await writeFile(source, `${"// peer\n".repeat(writes)}${content}`);
      selected = selection;
      return sessions.register(
        selection.request.query,
        selection.matches,
        selection.complete,
        context.cwd,
        context.signal,
        selection.request,
        selection.refresh,
        undefined,
        context.environment,
        selection.contents,
      );
    },
  );

  const result = await searching.tryResolve(request({ query: "label" }), { cwd: workspace });

  if (result.kind !== "resolved") throw Error("search failed");
  const data = searching.toScriptData?.(result.payload, {}) as {
    target?: string;
    matches: { target?: string; matchedText?: string; range: { startLine: number } }[];
  };
  expect(data.matches.map((match) => [match.range.startLine, match.matchedText])).toEqual([
    [1, "label"],
    [2, "label"],
  ]);
  // One server search and one registration: no second read of the file disagreed with the hits.
  expect(searches).toHaveBeenCalledTimes(1);
  expect(writes).toBe(1);
  // The anchors describe the file as it is now, with the hits where the writer moved them.
  const current = await readFile(source, "utf8");
  const ranges = [
    { start: { lineNumber: 2, column: 6 }, end: { lineNumber: 2, column: 11 } },
    { start: { lineNumber: 3, column: 0 }, end: { lineNumber: 3, column: 5 } },
  ];
  for (const [index, match] of data.matches.entries()) {
    const anchored = targets.resolve(match.target, workspace);
    expect(anchored.targets[0]?.expectedContent).toBe(current);
    expect(anchored.targets[0]?.ranges).toEqual([ranges[index]]);
    await targets.verify(anchored);
  }
  const all = targets.resolve(data.target, workspace);
  expect(all.targets[0]?.ranges).toEqual(ranges);
  await targets.verify(all);
  // A refresh, such as for an all-anchor after other edits, also returns the text its hits
  // were mapped onto, so it needs no second read either.
  const refreshed = await selected?.refresh();
  expect(refreshed?.contents?.get(source)).toBe(current);
  expect(refreshed?.matches.map((match) => match.lineNumber)).toEqual([2, 3]);
});

test("names the fatal compiler errors that can hide references", async () => {
  const coverage = {
    fatal: [{ source: path.join(cwd, "src/main.cpp"), line: 3, message: "'x.h' file not found" }],
    unopened: ["/workspace/skipped.cpp"],
    missingDiagnostics: ["/workspace/no-diagnostics.cpp"],
    unlisted: false,
  };
  backend.searchSymbols.mockResolvedValue({
    hits: [],
    contents: new Map(),
    complete: false,
    coverage,
  });

  const result = await resolver.tryResolve(request({ query: "label" }), { cwd });

  if (result.kind !== "resolved") throw Error("search failed");
  const formatted = await resolver.format(result.payload, { cwd });
  const text = formatted.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  for (const note of coverageNotes(coverage, (source) => path.relative(cwd, source)))
    expect(text).toContain(note);
  expect(text).toContain(`${path.join("src", "main.cpp")}:3 'x.h' file not found`);
  expect(registered?.complete).toBe(false);
  await expect(registered?.refresh()).resolves.toMatchObject({ complete: false });
});
