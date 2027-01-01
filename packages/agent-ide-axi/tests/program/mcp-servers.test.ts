import { type ChildProcessByStdio, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { sourceProgram } from "#tests/codemode/chat-processes.ts";
import { COMMAND_SERVER, LoginServer } from "#tests/mcp-servers/test-servers.ts";

const PROGRAM = sourceProgram(import.meta.resolve("#src/program/main.ts"));
const SECRET = "hunter2-hunter2";

// Each new process loads the modules from their TypeScript source.
vi.setConfig({ testTimeout: 60_000 });

let folder: string;
let web: LoginServer;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "mcp-servers-"));
  web = await new LoginServer().start();
  const gone = await new LoginServer().start();
  const nowhere = `${gone.address}/mcp?key=${SECRET}`;
  const lost = `${web.address}/keys/${SECRET}/mcp`;
  gone.close();
  await writeFile(path.join(folder, "server.cjs"), COMMAND_SERVER);
  const command = { command: process.execPath, args: ["server.cjs"], cwd: folder };
  // The reason has the last 300 characters, and they begin inside of the key.
  const wordy = { ...command, args: ["server.cjs", "x".repeat(290)] };
  const servers = [
    { id: "docs", name: "docs", note: "", on: false, ...command, env: {}, tools_off: [] },
    { id: "broken", name: "broken", on: true, ...command, env: { BROKEN: "1", KEY: SECRET } },
    { id: "wordy", name: "wordy", on: true, ...wordy, env: { BROKEN: "1", KEY: SECRET } },
    { id: "web", name: "web", on: true, url: `${web.address}/mcp`, headers: {}, tools_off: [] },
    { id: "nowhere", name: "nowhere", on: true, url: nowhere },
    { id: "lost", name: "lost", on: true, url: lost },
  ];
  await writeFile(path.join(folder, "servers.json"), JSON.stringify({ version: 1, servers }));
});

afterEach(async () => {
  web.close();
  await rm(folder, { recursive: true, force: true });
});

function start(...args: string[]): ChildProcessByStdio<null, Readable, Readable> {
  return spawn(process.execPath, [...PROGRAM, "mcp-servers", ...args], {
    env: { ...process.env, CODEMODE_MCP_SERVERS: path.join(folder, "servers.json") },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface Line {
  readonly url?: string;
  readonly state?: string;
  readonly reason?: string;
}

/** Runs a command to its end. The user opens each page at once. */
async function run(...args: string[]) {
  const child = start(...args);
  const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
  const errors = text(child.stderr);
  const lines: Line[] = [];
  for await (const line of createInterface({ input: child.stdout })) {
    const told = JSON.parse(line) as Line;
    lines.push(told);
    if (told.url !== undefined) await (await fetch(told.url)).text();
  }
  return { lines, errors: await errors, code: await ended };
}

const logins = async () => (await readdir(path.join(folder, "logins")).catch(() => [])).toSorted();

const readyTools = [
  { name: "find-page", description: "Finds pages", changes: false },
  { name: "delete-page", description: "", changes: true },
  { name: "count-pages", description: "", changes: true },
  { name: "draw-page", description: "", changes: true },
];

test("check gives the tools of a server, also of one that is off", async () => {
  expect(await run("check", "docs")).toEqual({
    lines: [{ state: "ready", tools: readyTools, login: false, account: null }],
    errors: "",
    code: 0,
  });
});

test("a server that fails gives the reason without its secrets", async () => {
  for (const [id, words] of [
    ["broken", "wrong key"],
    ["wordy", "xxx"],
    ["nowhere", "ECONNREFUSED"],
    ["lost", "No page"],
    ["gone", ""],
  ]) {
    const { lines, errors, code } = await run("check", id ?? "");
    expect(lines).toEqual([
      { state: "failed", reason: expect.stringContaining(words ?? "") as string },
    ]);
    expect(JSON.stringify(lines) + errors).not.toContain(SECRET.slice(-7));
    expect(code).toBe(0);
  }
});

test("one login counts for all processes until the logout", async () => {
  expect((await run("check", "web")).lines).toEqual([{ state: "login" }]);

  const { lines } = await run("login", "web");
  const ready = { state: "ready", tools: readyTools, login: true, account: null };
  expect(lines).toEqual([{ url: expect.stringContaining("/authorize?") as string }, ready]);
  expect(await logins()).toEqual(["web.json"]);
  const file = path.join(folder, "logins/web.json");
  if (process.platform !== "win32") {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  }

  // The server forgets the token, and two chats notice it at the same time.
  web.tokens.clear();
  const both = await Promise.all([run("check", "web"), run("check", "web")]);
  expect(both.map((result) => result.lines)).toEqual([[ready], [ready]]);
  expect(web.reused).toBe(0);
  // A login that can be renewed needs no browser.
  web.tokens.clear();
  expect((await run("login", "web")).lines).toEqual([ready]);

  const tokens = [...web.tokens, ...web.refreshTokens];
  expect(tokens.some((token) => JSON.stringify([lines, both]).includes(token))).toBe(false);
  expect(await readFile(file, "utf8")).toContain(tokens.at(-1));

  expect(await run("logout", "web")).toEqual({ lines: [], errors: "", code: 0 });
  expect(await logins()).toEqual([]);
  expect((await run("check", "web")).lines).toEqual([{ state: "login" }]);

  // A login goes also when its server is not in the list any more.
  await web.logInTo(path.join(folder, "logins/removed.json"));
  expect((await run("logout", "removed")).code).toBe(0);
  expect(await logins()).toEqual([]);
});

test("a login that the user refuses or cancels leaves nothing", async () => {
  web.refuses = true;
  const { lines } = await run("login", "web");
  expect(lines[1]).toEqual({
    state: "login",
    reason: expect.stringContaining("access_denied") as string,
  });

  const child = start("login", "web");
  const ended = new Promise((resolve) => child.once("close", resolve));
  child.stdout.once("data", () => child.kill("SIGTERM"));
  await ended;
  expect(await logins()).toEqual([]);
});

test("the check of the server of the agent tells if scripts have its tools", async () => {
  const check = async (entry?: Readonly<Record<string, unknown>>) => {
    const child = spawn(process.execPath, [...PROGRAM, "check-agent-server"], {
      cwd: folder,
      env: { ...process.env, CODEMODE_AGENT_SERVER: entry && JSON.stringify(entry) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
    return { errors: await text(child.stderr), code: await ended };
  };
  const command = { command: process.execPath, args: ["server.cjs"] };
  const entry = { id: "agent", name: "claude", on: true, ...command };

  expect(await check({ ...entry, only_tools: ["find-page"] })).toEqual({ code: 0, errors: "" });
  const without = await check({ ...entry, only_tools: ["find-page", "WebSearch"] });
  expect(without.code).toBe(1);
  expect(without.errors).toContain("WebSearch");
  expect(await check({ ...entry, env: { BROKEN: "1" } })).toMatchObject({ code: 1 });
  expect(await check()).toMatchObject({ code: 1 });
});
