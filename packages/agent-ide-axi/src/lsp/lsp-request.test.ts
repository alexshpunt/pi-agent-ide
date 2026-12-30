import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { LspClient } from "#src/lsp/servers/client.ts";
import { LspManager } from "#src/lsp/servers/manager.ts";
import { LspServerRegistry } from "#src/lsp/servers/registry.ts";
import { LspRequests } from "./lsp-request.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await LspManager.resetForTest();
});

test("an answer about a text that another session changed meanwhile is requested again", async () => {
  const workspace = path.resolve(".tmp/lsp-request");
  const uri = pathToFileURL(path.join(workspace, "note.fx")).href;
  const client = new LspClient({
    serverId: "fixture",
    rootUri: pathToFileURL(workspace).href,
    command: ["fixture"],
  });
  let version = 1;
  vi.spyOn(client, "documentVersion").mockImplementation(() => version);
  const request = vi
    .spyOn(client, "sendRequest")
    .mockImplementationOnce(async () => {
      version += 1;
      return [{ name: "outdated" }];
    })
    .mockResolvedValue([{ name: "current" }]);
  const manager = LspManager.init(
    LspServerRegistry.fromConfig({ version: 1, servers: {} }, workspace),
  );
  vi.spyOn(manager, "readSourceSnapshot").mockResolvedValue({ content: "text\n", version: "1" });
  vi.spyOn(manager, "openFile").mockResolvedValue({ client, uri, languageId: "fixture" });

  const answer = await new LspRequests(async () => manager).send(
    { method: "textDocument/documentSymbol", params: { textDocument: { uri: "note.fx" } } },
    workspace,
  );

  expect(answer).toEqual([{ name: "current" }]);
  expect(request).toHaveBeenCalledTimes(2);
});
