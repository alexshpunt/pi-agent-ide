// A script in a real Pi changes memory only through memory:// addresses: with one commit for each
// change, after a read, and never through the files of the store.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runScript } from "./run-script.ts";

const record = (summary: string): string =>
  `---\nkind: fact\nsummary: ${summary}\ndate: 2026-01-02\nsource_session: demo-session\n---\n\n"It is in the cupboard."\n`;
const catalog = `---\nkind: catalog\nsummary: Toys and where they are.\n---\n`;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

test("memory changes only through its addresses, with one commit for each change", async () => {
  // The shared Pi runs each case in a copy below the repository's .tmp folder, so that folder is the project.
  const tmp = path.join(process.cwd(), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "agent-data-memory-"));
  const data = await mkdtemp(path.join(tmpdir(), "agent-data-memory-store-"));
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
    const config = path.join(cwd, "pi-agent-data.json");
    await writeFile(
      config,
      JSON.stringify({
        projects: {
          [tmp]: {
            providers: { memory: "local" },
            local: { folder: data, memoryFolder: "memory" },
          },
        },
      }),
    );
    const file = path.join(store, "toys", "kite.md");
    const { output, failed } = await runScript({
      testName: "agent-data-memory",
      testFile: import.meta.filename,
      cwd,
      environment: { PI_AGENT_DATA_CONFIG: config },
      script: `
const stopped = (action) => action.then(() => text("DONE"), (error) => text("STOP " + error.message));
text(await read("memory://"));
await stopped(write("memory://toys/kite", ${JSON.stringify(record("Written without a read."))}));
await edit("memory://toys/kite", (body) => body.replace("cupboard", "garage"));
await write("memory://toys/ball", ${JSON.stringify(record("Where the red ball is."))});
await stopped(write(${JSON.stringify(file)}, "direct"));
await stopped(edit(${JSON.stringify(file)}, () => "direct"));`,
    });
    expect(failed, output).toBe(false);
    expect(output).toContain("memory://toys (1 record)");
    expect(output).not.toContain("DONE");
    const stops = output.split("\n").filter((line) => line.startsWith("STOP "));
    expect(stops).toHaveLength(3);
    for (const stop of stops) expect(stop).toContain("memory://toys/kite");
    expect(await readFile(file, "utf8")).toContain("garage");
    const subjects = git(data, "log", "--format=%s").trim().split("\n");
    expect(subjects).toEqual(["Memory: Add toys/ball", "Memory: Update toys/kite", "Seed"]);
    expect(git(data, "status", "--porcelain")).toBe("");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  }
}, 120000);
