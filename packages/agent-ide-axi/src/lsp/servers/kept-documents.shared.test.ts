import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { URI } from "vscode-uri";
import { expect, onTestFinished, test } from "vitest";
import { LspClient } from "./client.ts";
import { LspSharedServers } from "./shared-servers.ts";

const installed = (() => {
  try {
    execFileSync("typescript-language-server", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test.skipIf(!installed)(
  "another session of a shared tsserver gets ranges of a kept file as it is on disk",
  async () => {
    await mkdir(".tmp/kept-documents", { recursive: true });
    const cwd = await mkdtemp(path.resolve(".tmp/kept-documents/shared-"));
    // Socket paths have a short length limit.
    const sockets = await mkdtemp(path.join(os.tmpdir(), "lsp-kept-"));
    const clients: LspClient[] = [];
    onTestFinished(async () => {
      await Promise.all(clients.map((client) => client.dispose()));
      await rm(cwd, { recursive: true, force: true });
      await rm(sockets, { recursive: true, force: true });
    });
    const declaration = "export const target = 1;\n";
    const usage = 'import { target } from "./declaration";\ntarget;\n';
    const declared = path.join(cwd, "declaration.ts");
    const used = path.join(cwd, "usage.ts");
    await writeFile(path.join(cwd, "tsconfig.json"), '{ "include": ["*.ts"] }\n');
    await writeFile(declared, declaration);
    await writeFile(used, usage);
    const session = async () => {
      const client = new LspClient({
        serverId: "typescript",
        rootUri: URI.file(cwd).toString(),
        command: ["typescript-language-server", "--stdio"],
        sharedServers: new LspSharedServers({ directory: sockets }),
        idleTimeoutMs: 500,
      });
      clients.push(client);
      await client.start();
      return client;
    };
    const lines = async (client: LspClient) => {
      const found = await client.sendRequest<{ uri: string; range: { start: { line: number } } }[]>(
        "textDocument/references",
        {
          textDocument: { uri: URI.file(declared).toString() },
          position: { line: 0, character: 13 },
          context: { includeDeclaration: false },
        },
      );
      return found
        .filter((location) => location.uri === URI.file(used).toString())
        .map((location) => location.range.start.line);
    };

    // The first session's search was cut: it keeps the usage file it opened.
    const first = await session();
    const uri = URI.file(used).toString();
    const release = first.retainDocument(uri);
    first.syncDocument(uri, usage, "typescript");
    first.keepDocuments(new Map([[uri, { source: used, release }]]), 60_000);

    // The second session never opens that file.
    const second = await session();
    second.openDocument(URI.file(declared).toString(), declaration, "typescript");
    await expect.poll(() => lines(second), { timeout: 20_000 }).toEqual([0, 1]);

    await writeFile(used, `// moved\n// moved\n${usage}`);

    await expect.poll(() => lines(second), { timeout: 10_000 }).toEqual([2, 3]);
  },
  60_000,
);
