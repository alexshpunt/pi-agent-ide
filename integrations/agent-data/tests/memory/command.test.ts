import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { git } from "#agent-data-tests/support.ts";
import { catalog, memoryFixture, record } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

const program = path.join(path.dirname(path.dirname(import.meta.dirname)), "bin", "memory-axi");
let store: Awaited<ReturnType<typeof memoryFixture>>;
let project: string;

beforeEach(async () => {
  store = await memoryFixture();
  project = await mkdtemp(path.join(tmpdir(), "memory-axi-"));
  const local = { folder: store.repository, memoryFolder: "memory", taskPrefix: "TEST" };
  await writeFile(
    path.join(project, "config.json"),
    JSON.stringify({ projects: { [project]: { providers: { memory: "local" }, local } } }),
  );
});
afterEach(async () => {
  await store.dispose();
  await rm(project, { recursive: true, force: true });
});

async function run(args: readonly string[], options: { input?: string; cwd?: string } = {}) {
  const env = { ...process.env, PI_AGENT_DATA_CONFIG: path.join(project, "config.json") };
  return new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => {
    const child = execFile(
      process.execPath,
      [program, ...args],
      { cwd: options.cwd ?? project, env },
      (error, stdout, stderr) => {
        done({ code: error?.code ?? 0, stdout, stderr });
      },
    );
    child.stdin?.end(options.input ?? "");
  });
}

const lastCommit = (): string => git(store.repository, "log", "-1", "--format=%s").trim();

it("lists the store and reads a record as it is, with a short or a full address", async () => {
  expect((await run([])).stdout).toContain("memory://toys (1 record)");
  expect((await run(["read", "toys/kite"])).stdout).toBe(record());
  expect((await run(["read", "memory://toys/kite"])).stdout).toBe(record());

  const below = await mkdtemp(path.join(project, "below-"));
  expect((await run(["read", "toys/kite"], { cwd: below })).stdout).toBe(record());
});

it("searches for records with all words and shows the lines that match", async () => {
  await store.put("animals/_catalog.md", catalog("Animals."));
  await store.put("animals/bird.md", record("The blue bird."));

  const found = await run(["search", "BLUE cupboard"]);
  expect(found.stdout).toContain("memory://toys/kite · fact · Where the blue kite is stored.");
  expect(found.stdout).toContain('  8: "It is in the cupboard."');
  expect(found.stdout).toContain("memory://animals/bird");

  const inCatalog = await run(["search", "blue", "--catalog", "toys"]);
  expect(inCatalog.stdout).not.toContain("memory://animals/bird");
  const limited = await run(["search", "blue", "--limit", "1"]);
  expect(limited.stdout.match(/^memory:/gmu)).toHaveLength(1);
});

it("creates, replaces, renames and deletes records with one commit each", async () => {
  expect((await run(["write", "toys/ball"], { input: record("The ball.") })).code).toBe(0);
  expect(lastCommit()).toBe("Memory: Add toys/ball");

  const refused = await run(["write", "toys/ball"], { input: record("Another ball.") });
  expect(refused).toMatchObject({ code: 1, stdout: "" });
  expect((await run(["read", "toys/ball"])).stdout).toBe(record("The ball."));

  await run(["write", "toys/ball", "--replace"], { input: record("Another ball.") });
  expect((await run(["read", "toys/ball"])).stdout).toBe(record("Another ball."));

  await run(["mv", "toys/ball", "toys/red-ball"]);
  expect(await readFile(path.join(store.root, "toys/red-ball.md"), "utf8")).toBe(
    record("Another ball."),
  );

  await run(["rm", "toys/red-ball", "toys/kite"]);
  expect(await store.provider.listRecords("toys")).toEqual([]);
  expect(lastCommit()).toBe("Memory: Delete toys/kite");
  expect(store.commits()).toBe(6);
});

it("fails without a change for a missing record, wrong arguments and a project without memory", async () => {
  expect(await run(["rm", "toys/nothing"])).toMatchObject({ code: 1, stdout: "" });
  expect(await run(["rm"])).toMatchObject({ code: 2, stdout: "" });
  expect(await run(["burn", "toys/kite"])).toMatchObject({ code: 2, stdout: "" });
  expect(await run(["rm", "toys/kite"], { cwd: tmpdir() })).toMatchObject({ code: 1, stdout: "" });
  expect(store.commits()).toBe(1);
});
