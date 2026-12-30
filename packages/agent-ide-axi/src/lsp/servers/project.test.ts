import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { LspClient } from "./client.ts";
import { loadQueryProject } from "./project.ts";

afterEach(() => vi.restoreAllMocks());

function client() {
  return new LspClient({
    serverId: "fixture",
    rootUri: pathToFileURL(process.cwd()).href,
    command: ["fixture"],
  });
}

test("loads unopened project files only through the server's advertised command", async () => {
  const provider = client();
  const supported = vi.spyOn(provider, "supportsCommand").mockReturnValue(false);
  const uri = pathToFileURL("/workspace/source.ts").href;
  const projectFiles = ["/workspace/source.ts", "/workspace/other.ts"];
  vi.spyOn(provider, "serverDocumentPath").mockReturnValue("/workspace/source.ts");
  const request = vi.spyOn(provider, "sendRequest").mockResolvedValue({
    success: true,
    body: { fileNames: projectFiles },
  });
  expect(await loadQueryProject(provider, uri)).toEqual({ files: [], configured: false });
  expect(request).not.toHaveBeenCalled();
  supported.mockReturnValue(true);
  const signal = new AbortController().signal;
  expect((await loadQueryProject(provider, uri, signal)).files).toEqual(projectFiles);
  expect(request).toHaveBeenCalledWith(
    "workspace/executeCommand",
    {
      command: "typescript.tsserverRequest",
      arguments: [
        "projectInfo",
        { file: "/workspace/source.ts", needFileNameList: true },
        { isAsync: false, expectsResult: true },
      ],
    },
    signal,
  );
});
