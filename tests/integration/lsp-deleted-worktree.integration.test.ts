import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { enableNativeCodemode } from "#integration/support/pi-runtime/fixtures.ts";

const exec = promisify(execFile);

test("a server stops when its Git worktree is removed while Pi is still using it", async () => {
  // Short, private paths keep the shared host socket separate from other tests.
  const base = await mkdtemp(path.join(os.tmpdir(), "lsp-worktree-"));
  const repo = path.join(base, "repo");
  const worktree = path.join(base, "worktree");
  const tmp = path.join(base, "tmp");
  const pidFile = path.join(base, "server.pid");
  const server = path.join(base, "server");
  const fixture = path.resolve("tests/integration/fixtures/lsp-owner-server.py");
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => exec("git", args, { env: gitEnv });

  try {
    await mkdir(repo);
    await mkdir(tmp);
    await git("-C", repo, "init", "-q");
    await writeFile(path.join(repo, "note.ts"), 'const label = "test";\n');
    await git("-C", repo, "add", "note.ts");
    await git(
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    await git("-C", repo, "worktree", "add", "--detach", worktree);
    await writeFile(server, `#!/bin/sh\necho $$ > "${pidFile}"\nexec python3 "${fixture}"\n`);
    await chmod(server, 0o755);
    const configDir = path.join(worktree, ".pi/pi-agent-ide");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "lsp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: {
          fixture: {
            command: [server],
            rootMarkers: [],
            languages: { typescript: { extensions: [".ts"] } },
            capabilities: [],
          },
        },
      }),
    );

    await enableNativeCodemode(worktree);
    const result = await new PiIntegrationTest({
      testName: "lsp-deleted-worktree",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd: worktree,
      // A shared runner copies cwd; this scenario must delete the actual Git worktree.
      transport: "rpc",
      isolateUserResources: true,
      environment: { TMPDIR: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["codemode", "lsp", "bash"],
      timeoutMs: 60_000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "search",
              name: "codemode",
              arguments: {
                code: 'text(await lsp("textDocument/documentSymbol", { textDocument: { uri: "note.ts" } }));',
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [
            toolCall({
              id: "remove",
              name: "bash",
              arguments: {
                command: `set -eu\npid=$(cat "${pidFile}")\nkill -0 "$pid"\ngit -C "${repo}" worktree remove --force "${worktree}"\nfor i in $(seq 1 150); do\n  if ! kill -0 "$pid" 2>/dev/null; then printf 'SERVER_STOPPED\\n'; exit 0; fi\n  sleep 0.1\ndone\nexit 1`,
                timeoutSeconds: 20,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Search for label and remove the worktree.");

    const search = getToolResultText(result, "search");
    expect(getToolExecution(result, "search").isError, search).toBe(false);
    expect(search).toContain("label");
    const removal = getToolResultText(result, "remove");
    expect(getToolExecution(result, "remove").isError, removal).toBe(false);
    expect(removal).toContain("SERVER_STOPPED");
  } finally {
    // A red regression leaves the server running; stop only this test's recorded process.
    const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    if (Number.isSafeInteger(pid) && pid > 0) {
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      if (cwd === worktree || cwd === `${worktree} (deleted)`) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* Already stopped. */
        }
      }
    }
    await rm(base, { recursive: true, force: true });
  }
}, 75_000);
