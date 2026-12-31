import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { HostContext } from "agent-ide-host";

import { type Chat, openChat } from "#src/codemode/chat.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";
import { ChatServers } from "#src/mcp-servers/chat-servers.ts";
import { COMMAND_SERVER, LoginServer } from "#tests/mcp-servers/test-servers.ts";

const SECRET = "hunter2-hunter2";
/** The tools of the servers do not use it. */
const NO_CONTEXT = {} as HostContext;

// Each test starts the modules and servers, which a busy computer does slowly.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let folder: string;
let web: LoginServer;
let chat: Chat | undefined;
let errors: unknown[];

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "chat-servers-"));
  web = await new LoginServer().start();
  chat = undefined;
  errors = [];
  await writeFile(path.join(folder, "server.cjs"), COMMAND_SERVER);
  vi.stubEnv("PI_CODING_AGENT_DIR", folder);
  vi.stubEnv("CODEMODE_MCP_SERVERS", path.join(folder, "servers.json"));
  await setServers({});
});

afterEach(async () => {
  await chat?.close();
  web.close();
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

/** The servers of the user. `changes` go into the entry of `team-docs`. */
async function setServers(changes: {
  on?: boolean;
  tools_off?: string[];
  timeout?: number;
}): Promise<void> {
  const command = { command: process.execPath, args: ["server.cjs"] };
  const servers = [
    { id: "docs", name: "team-docs", note: "Pages of the team", on: true, ...command, ...changes },
    { id: "broken", name: "broken", on: true, ...command, env: { BROKEN: "1", KEY: SECRET } },
    { id: "web", name: "web", on: true, url: `${web.address}/mcp` },
  ];
  await writeFile(path.join(folder, "servers.json"), JSON.stringify({ version: 1, servers }));
}

async function start(
  agent?: () => AgentTools,
): Promise<(code: string) => Promise<{ text: string; isError: boolean }>> {
  const opened = await openChat({
    cwd: folder,
    sessionId: path.basename(folder),
    onError: (error) => errors.push(error),
  });
  chat = opened;
  let count = 0;
  return async (code) => {
    const { content, isError } = await opened.run({
      id: `script-${++count}`,
      code,
      agent: agent?.(),
    });
    return {
      text: content
        .map((item) => (item.type === "text" ? item.text : `[${item.mimeType}]`))
        .join("\n"),
      isError,
    };
  };
}

test("a script calls the tools of a server with one connection for the chat", async () => {
  const run = await start();
  const { text } = await run(`
    const found = JSON.parse(await tools.team_docs.find_page({ words: "plan" }));
    const { pages } = await tools.team_docs.count_pages();
    image((await tools.team_docs.draw_page()).find((block) => block.type === "image"));
    return { found, pages };
  `);
  expect(text).toContain("[image/png]");
  expect(text).toContain('"found":{"name":"find-page","arguments":{"words":"plan"}');

  expect(text).toContain('"pages":3');

  const process = "return JSON.parse(await tools.team_docs.delete_page()).process";
  expect((await run(process)).text).toBe((await run(process)).text);
});

test("api shows the servers, their tools and what fits a search", async () => {
  const run = await start();
  expect((await run("return api()")).text).toBe("team_docs: Pages of the team\nbroken\nweb");

  const { text } = await run('return api("team-docs")');
  expect(text).toContain("tools.team_docs.find_page(args: { words: string })");
  expect(text).toContain("tools.team_docs.count_pages(args: {}): Promise<{ pages?: number }>");

  // The instructions of a server can be long, and then `api` names the function for them.
  expect(text).toContain('describeNamespace("team_docs")');
  expect((await run('return describeNamespace("team_docs")')).text).toContain("The end.");

  const search = await run('return api({ query: "find a page" })');
  expect(search.isError).toBe(false);
  expect(search.text).toContain("tools.team_docs.find_page(");
  expect(search.text).toContain("broken failed: ");
  expect(search.text).toMatch(/web needs a login/u);
});

test("a script calls the own tools of the agent in the session that runs it", async () => {
  // The agent starts again during the chat, and then its server has another address.
  let starts = 1;
  const run = await start(() => ({
    session: "ses_1",
    entry: JSON.stringify({
      id: "agent",
      name: "opencode",
      note: "Its own tools",
      on: true,
      command: process.execPath,
      args: ["server.cjs", String(starts)],
    }),
  }));

  expect((await run("return api()")).text).toContain("opencode: Its own tools");
  const own = await run('return tools.opencode.find_page({ words: "plan" })');
  expect(own.text).toContain('"ai.opencode/sessionID":"ses_1"');
  // The servers of the user learn nothing about the session.
  expect((await run('return tools.team_docs.find_page({ words: "plan" })')).text).not.toContain(
    "ses_1",
  );

  const ofProcess = 'return JSON.parse(await tools.opencode.find_page({ words: "" })).process';
  const first = await run(ofProcess);
  expect((await run(ofProcess)).text).toBe(first.text);
  starts = 2;
  expect((await run(ofProcess)).text).not.toBe(first.text);

  // The program around the agent can have no list.
  vi.stubEnv("CODEMODE_MCP_SERVERS", undefined);
  expect((await run("return tools.opencode.find_page({})")).isError).toBe(false);
});

test("a script has only the tools that the entry of the agent names", async () => {
  const run = await start(() => ({
    entry: JSON.stringify({
      id: "agent",
      name: "claude",
      on: true,
      command: process.execPath,
      args: ["server.cjs"],
      only_tools: ["find-page"],
    }),
  }));

  const shown = (await run('return api("claude")')).text;
  expect(shown).toContain("find_page");
  expect(shown).not.toContain("delete_page");
  expect((await run("return tools.claude.find_page({})")).isError).toBe(false);
  expect((await run("return tools.claude.delete_page({})")).isError).toBe(true);
});

test("a call takes as long as the timeout of its server permits", async () => {
  await setServers({ timeout: 600_000 });
  const run = await start();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const slow = run('return tools.team_docs.find_page({ words: "slow" })');
    await vi.waitFor(() => expect(existsSync(path.join(folder, "slow-started"))).toBe(true), {
      timeout: 30_000,
    });
    await vi.advanceTimersByTimeAsync(300_000);
    await writeFile(path.join(folder, "slow-go"), "");
    expect((await slow).text).toContain('"words":"slow"');
  } finally {
    vi.useRealTimers();
  }
});

test("a tool or a server that is off fails with the reason, also in a chat that runs", async () => {
  const run = await start();
  expect((await run("return tools.team_docs.delete_page()")).isError).toBe(false);

  await setServers({ tools_off: ["delete-page"] });
  const { text } = await run('return api("team_docs")');
  expect(text).not.toContain("delete_page");
  expect(text).toContain("turned 1 of the tools of team-docs off");
  const toolOff = await run("return tools.team_docs.delete_page()");
  expect(toolOff).toMatchObject({
    isError: true,
    text: expect.stringMatching(/delete-page.* off/u) as string,
  });
  expect((await run("return tools.team_docs.find_page({})")).isError).toBe(false);

  await setServers({ on: false });
  const off = await run("return tools.team_docs.find_page({})");
  expect(off).toMatchObject({
    isError: true,
    text: expect.stringContaining("team-docs is off") as string,
  });
  expect((await run("return api()")).text).not.toContain("team_docs");

  await setServers({});
  expect((await run("return tools.team_docs.find_page({})")).isError).toBe(false);
});

test("a server that fails stops only its own call and shows no secret", async () => {
  const run = await start();
  const { text, isError } = await run(`
    const failures = [];
    for (const call of [
      () => tools.broken.find_page({}),
      () => tools.web.find_page({}),
      () => tools.team_docs.find_page({ words: "fail" }),
      () => tools.team_docs.lose_page({}),
    ]) await call().catch((error) => failures.push(error.message));
    return [...failures, await api("broken"), await tools.team_docs.find_page({ words: "plan" })];
  `);
  expect(isError).toBe(false);
  const [broken, login, failed, unknown, about, found] = JSON.parse(text) as string[];
  expect(broken).toContain("wrong key");
  expect(login).toContain("web needs a login");
  expect(failed).toContain('"words":"fail"');
  expect(unknown).toContain('api("team_docs")');
  expect(about).toContain("wrong key");
  expect(found).toContain("plan");
  expect(text).not.toContain(SECRET);
});

test("two chats refresh one login once, and a logout counts for both", async () => {
  await web.logInTo(path.join(folder, "logins/web.json"));
  const file = path.join(folder, "servers.json");
  // Each chat has a process of its own, and here only the servers of two chats.
  const both = [1, 2].map(() => new ChatServers({ file, cwd: folder }));
  const callBoth = () =>
    Promise.all(
      both.map(async (servers) => {
        const tool = (await servers.forScript()).tool("web__find_page");
        return tool.execute("call", { words: "plan" }, undefined, undefined, NO_CONTEXT);
      }),
    );
  try {
    await callBoth();
    web.tokens.clear();
    const results = await callBoth();
    expect(JSON.stringify(results)).toMatch(/plan.*plan/u);
    expect(web.reused).toBe(0);

    await rm(path.join(folder, "logins/web.json"));
    await expect(callBoth()).rejects.toThrow("needs a login");
  } finally {
    await Promise.all(both.map((servers) => servers.close()));
  }
});

test("a server that ended starts again at the next call", async () => {
  const run = await start();
  const first = await run("return JSON.parse(await tools.team_docs.delete_page()).process");
  process.kill(Number(first.text));
  await vi.waitFor(async () => {
    const next = await run("return JSON.parse(await tools.team_docs.delete_page()).process");
    expect(next.isError).toBe(false);
    expect(next.text).not.toBe(first.text);
  });
});

test("a broken list stops no script", async () => {
  await writeFile(path.join(folder, "servers.json"), `{"servers": "${SECRET}`);
  const run = await start();
  expect((await run('await write("new.txt", "new"); return read("new.txt")')).isError).toBe(false);
  const { text, isError } = await run("return api()");
  expect(isError).toBe(true);
  expect(text).toContain("servers.json");
  expect(text + errors.join("\n")).not.toContain(SECRET);
});
