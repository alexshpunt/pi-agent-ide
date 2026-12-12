// A real Pi with the agent data extension: memory:// through the ordinary tools on the store
// that pi-agent-data.json chooses, with a commit for every change and the file tools refused.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const extension = path.join(path.dirname(import.meta.dirname), "src/index.ts");

const record = (summary: string): string =>
  `---\nkind: fact\nsummary: ${summary}\ndate: 2026-01-02\nsource_session: demo-session\n---\n\n"It is in the cupboard."\n`;
const catalog = `---\nkind: catalog\nsummary: Toys and where they are.\n---\n`;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

const call = (id: string, name: string, args: Record<string, unknown>) =>
  assistantMessage(
    [
      toolCall({
        id,
        name,
        arguments: args,
        chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
      }),
    ],
    { stopReason: "toolUse" },
  );

test("memory:// reads, edits, searches and commits through the configured store", async () => {
  const ide = await currentIde();
  // The shared Pi runs each case in a copy below the repository's .tmp folder, so that folder is the project.
  const tmp = path.join(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "agent-data-memory-"));
  const data = await mkdtemp(path.join(tmpdir(), "agent-data-memory-store-"));
  const agentDir = await mkdtemp(path.join(tmpdir(), "agent-data-memory-agent-"));
  try {
    git(data, "init", "--quiet");
    git(data, "config", "user.name", "Test");
    git(data, "config", "user.email", "test@example.com");
    const store = path.join(data, "memory");
    await mkdir(path.join(store, "toys"), { recursive: true });
    await writeFile(path.join(store, "toys", "_catalog.md"), catalog);
    await writeFile(path.join(store, "toys", "kite.md"), record("Where the blue kite is stored."));
    git(data, "add", "-A");
    git(data, "commit", "--quiet", "-m", "Seed");
    await mkdir(path.join(agentDir, "config"), { recursive: true });
    await writeFile(
      path.join(agentDir, "config", "pi-agent-data.json"),
      JSON.stringify({
        projects: {
          [tmp]: {
            providers: { memory: "local" },
            local: { folder: data, memoryFolder: "memory" },
          },
        },
      }),
    );
    const fileTool = path.join(store, "toys", "kite.md");
    await mkdir(path.join(cwd, "source"));
    await writeFile(path.join(cwd, "source", "kite.md"), "not a memory record");
    const result = await new PiIntegrationTest({
      testName: "agent-data-memory",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: false,
      environment: { PI_CODING_AGENT_DIR: agentDir },
      extensions: [ide.extension, extension],
      tools: ["read", "search", "write", "replace", "insert", "delete", "move", "copy"],
      timeoutMs: 90000,
      conversation: [
        call("index", "read", { path: "memory://" }),
        call("guide", "read", { path: "docs:memory" }),
        call("catalog", "read", { path: "memory://toys" }),
        call("blind-write", "write", {
          path: "memory://toys/kite",
          content: record("Overwritten without a read."),
        }),
        call("read", "read", { path: "memory://toys/kite" }),
        call("replace", "replace", {
          path: "memory://toys/kite",
          at: "cupboard",
          text: "garage",
        }),
        call("create", "write", {
          path: "memory://toys/ball",
          content: record("Where the red ball is."),
        }),
        call("bad", "write", { path: "memory://toys/bad", content: "no header" }),
        call("search", "search", { path: "memory://", query: "garage" }),
        call("move", "move", { path: "memory://toys/ball", target: "memory://toys/red-ball" }),
        call("file-write", "write", { path: fileTool, content: "direct" }),
        call("file-delete", "delete", { path: fileTool }),
        call("directory-copy-allowed", "copy", { path: "source", target: "copied" }),
        call("directory-copy-denied", "copy", { path: "source", target: path.join(store, "toys") }),
        call("delete", "delete", { path: "memory://toys/red-ball" }),
        assistantMessage([
          text("Done.", { chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER } }),
        ]),
      ],
    }).run("Use my memory.");
    await ide.record(result.artifacts.directory);

    const failures: Record<string, string> = {
      "blind-write": "MEMORY_READ_FIRST",
      bad: "MEMORY_FRONT_MATTER_MISSING",
    };
    for (const id of [
      "index",
      "guide",
      "catalog",
      "blind-write",
      "read",
      "replace",
      "create",
      "bad",
      "search",
      "move",
      "delete",
    ]) {
      expect(getToolExecution(result, id).isError, `${id}: ${getToolResultText(result, id)}`).toBe(
        id in failures,
      );
      if (failures[id])
        expect(JSON.stringify(getToolExecution(result, id))).toContain(failures[id]);
    }
    expect(getToolResultText(result, "index")).toContain("memory://toys (1 record)");
    expect(getToolResultText(result, "catalog")).toContain("memory://toys/kite");
    expect(getToolResultText(result, "search")).toContain("memory://toys/kite");
    expect(getToolResultText(result, "create")).toMatch(/Committed [0-9a-f]+\./u);
    for (const id of ["file-write", "file-delete"]) {
      expect(getToolExecution(result, id).isError, id).toBe(true);
      expect(JSON.stringify(getToolExecution(result, id))).toContain("memory://toys/kite");
    }
    expect(getToolExecution(result, "directory-copy-allowed").isError).toBe(false);
    expect(await readFile(path.join(cwd, "copied", "kite.md"), "utf8")).toBe("not a memory record");
    expect(getToolExecution(result, "directory-copy-denied").isError).toBe(true);
    // The file tools changed nothing, and every successful change is one commit.
    expect(await readFile(fileTool, "utf8")).toContain("garage");
    const subjects = git(data, "log", "--format=%s").trim().split("\n");
    expect(subjects).toEqual([
      "Memory: Delete toys/red-ball",
      "Memory: Move toys/ball -> toys/red-ball",
      "Memory: Add toys/ball",
      "Memory: Update toys/kite",
      "Seed",
    ]);
    expect(git(data, "status", "--porcelain")).toBe("");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
}, 120000);
