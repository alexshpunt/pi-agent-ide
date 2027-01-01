import { afterEach, expect, test, vi } from "vitest";
import { createLspDiagnosticSource } from "./diagnostic-source.ts";
import { LspClient } from "#src/lsp/servers/client.ts";
import type { LspPushDiagnosticsEvent } from "#src/lsp/servers/manager.ts";

afterEach(() => vi.restoreAllMocks());

test("uses the resolved external project for language-server diagnostics", async () => {
  const getOrStart = vi.fn().mockResolvedValue(null);
  const manager = {
    getOrStart,
    languageId: () => "typescript",
    onPushDiagnostics: () => () => {},
  };
  const managerFor = vi.fn().mockResolvedValue(manager);
  const source = createLspDiagnosticSource(managerFor, async () => ({
    cwd: "/external/project",
    external: true,
  }));

  const signal = new AbortController().signal;
  await expect(
    source.diagnose("/external/project/src/file.ts", {
      cwd: "/current/project",
      content: "bad",
      signal,
      publish: vi.fn(),
    }),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(managerFor).toHaveBeenCalledWith("/external/project", true, signal);
  expect(getOrStart).toHaveBeenCalledWith(
    "/external/project/src/file.ts",
    "/external/project",
    "diagnostics",
    signal,
  );
});
test("late empty TypeScript pushes requery complete reports without resyncing the document", async () => {
  const client = new LspClient({
    serverId: "custom-name",
    rootUri: "file:///project",
    command: ["/tools/typescript-language-server", "--stdio"],
  });
  vi.spyOn(client, "supportsCommand").mockReturnValue(true);
  vi.spyOn(client, "syncDocument").mockImplementation(() => {});
  vi.spyOn(client, "documentVersion").mockReturnValue(1);
  vi.spyOn(client, "sendRequest").mockImplementation(async (method, parameters) => {
    if (method === "textDocument/diagnostic")
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    const args = parameters as { arguments: [string] };
    return {
      success: true,
      body:
        args.arguments[0] === "semanticDiagnosticsSync"
          ? [
              {
                message: "Wrong type",
                category: "error",
                code: 2322,
                startLocation: { line: 1, offset: 1 },
              },
            ]
          : [],
    };
  });
  type Event = LspPushDiagnosticsEvent;
  let push: (event: Event) => void = () => {};
  const unsubscribe = vi.fn();
  const manager = {
    getOrStart: async () => client,
    languageId: () => "typescript",
    onPushDiagnostics: (handler: typeof push) => {
      push = handler;
      return unsubscribe;
    },
  };
  const controller = new AbortController();
  const publish = vi.fn();
  const report = await createLspDiagnosticSource(async () => manager).diagnose("/project/file.ts", {
    cwd: "/project",
    content: "bad",
    signal: controller.signal,
    publish,
  });
  expect(report).toMatchObject({
    source: "typescript-language-server",
    status: "ready",
    diagnostics: [{ code: "2322" }],
  });
  push({
    uri: client.toUri("/project/file.ts"),
    serverId: "custom-name",
    cwd: "/project",
    diagnostics: [],
  });
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  expect(publish).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "ready",
      source: "typescript-language-server",
      diagnostics: [expect.objectContaining({ code: "2322" })],
    }),
  );
  expect(client.syncDocument).toHaveBeenCalledOnce();
  controller.abort();
  expect(unsubscribe).toHaveBeenCalledOnce();
  push({
    uri: client.toUri("/project/file.ts"),
    serverId: "custom-name",
    cwd: "/project",
    diagnostics: [],
  });
  expect(publish).toHaveBeenCalledOnce();
});

test("a burst of pushes requeries a held document once after the pushes pause", async () => {
  const client = new LspClient({
    serverId: "custom-name",
    rootUri: "file:///project",
    command: ["/tools/typescript-language-server", "--stdio"],
  });
  vi.spyOn(client, "supportsCommand").mockReturnValue(true);
  vi.spyOn(client, "syncDocument").mockImplementation(() => {});
  vi.spyOn(client, "documentVersion").mockReturnValue(1);
  const sendRequest = vi.spyOn(client, "sendRequest").mockImplementation(async (method) => {
    if (method === "textDocument/diagnostic")
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    return { success: true, body: [] };
  });
  let push: (event: LspPushDiagnosticsEvent) => void = () => {};
  const manager = {
    getOrStart: async () => client,
    languageId: () => "typescript",
    onPushDiagnostics: (handler: typeof push) => {
      push = handler;
      return () => {};
    },
  };
  const controller = new AbortController();
  const publish = vi.fn();
  await createLspDiagnosticSource(async () => manager).diagnose("/project/file.ts", {
    cwd: "/project",
    content: "bad",
    signal: controller.signal,
    publish,
  });
  // The first report tries a pull, then asks for three completed TypeScript diagnostic kinds.
  expect(sendRequest).toHaveBeenCalledTimes(4);
  vi.useFakeTimers();
  try {
    const event = {
      uri: client.toUri("/project/file.ts"),
      serverId: "custom-name",
      cwd: "/project",
      diagnostics: [],
    };
    for (let index = 0; index < 3; index += 1) {
      push(event);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(sendRequest).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledOnce();
    expect(sendRequest).toHaveBeenCalledTimes(7);
  } finally {
    controller.abort();
    vi.useRealTimers();
  }
});
