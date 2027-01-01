import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import { openChat } from "#src/codemode/chat.ts";
import { describeTool } from "#src/codemode/describe-tool.ts";
import { scriptToolDescription } from "#src/codemode/script-tool.ts";
import { USUAL_TOOLS } from "#src/program/describe-command.ts";

const fail = (error: unknown): never => {
  throw error;
};

const repository = import.meta.dirname.split(`${path.sep}packages${path.sep}`)[0] ?? "";
let folder: string;
let project: string;

/** A user with all that makes the description longer: two kinds of machines and our packages. */
beforeAll(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "script-tool-"));
  project = path.join(folder, "project");
  await mkdir(project);
  vi.stubEnv("PI_CODING_AGENT_DIR", folder);
  await mkdir(path.join(folder, "pi-agent-ide"));
  const targets = [
    { id: "workstation", host: "workstation", workspace: "/home/me/projects/app" },
    { id: "windows", host: "windows", workspace: "C:/projects/app", os: "windows" },
  ];
  await writeFile(path.join(folder, "pi-agent-ide/ssh.json"), JSON.stringify({ targets }));
  const packages = ["agent-data", "github", "linear"].map((name) =>
    path.join(repository, "integrations", name),
  );
  await writeFile(path.join(folder, "settings.json"), JSON.stringify({ packages }));
  // Only a project with a memory has its addresses in the description.
  const data = path.join(folder, "data.json");
  const local = { folder: path.join(folder, "data") };
  const settings = { providers: { memory: "local" }, local };
  await writeFile(data, JSON.stringify({ projects: { [project]: settings } }));
  vi.stubEnv("PI_AGENT_DATA_CONFIG", data);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

const functionsOf = (description: string) =>
  new Set([...description.matchAll(/^declare function (\w+)\(/gmu)].map(([, name]) => name));

test("the description comes from the modules and fits into Claude Code", async () => {
  const description = await describeTool(project, "messages", fail);

  expect(description.length).toBeLessThanOrEqual(4096);
  expect([...functionsOf(description)]).toEqual(
    expect.arrayContaining([
      "read",
      "edit",
      "write",
      "lsp",
      "bash",
      "powershell",
      "tmux",
      "text",
      "store",
    ]),
  );
  expect(description).toContain("github:owner/repo/issues/12");
  // A busy computer gets the text without the modules.
  const usual = functionsOf(scriptToolDescription(USUAL_TOOLS, "messages"));
  expect([...usual].filter((name) => !functionsOf(description).has(name))).toEqual([]);
  expect(usual.size).toBeGreaterThan(8);
}, 60_000);

test("each MCP server that is on has a line, and 20 of them fit", async () => {
  const servers = Array.from({ length: 20 }, (_, index) => ({
    id: `s${index}`,
    name: `server-${index}`,
    note: `Notes, tasks and documents of team ${index}, with comments`,
    on: index !== 7,
    command: "server",
  }));
  const file = path.join(folder, "servers.json");
  const describeWith = async (list: readonly object[]) => {
    await writeFile(file, JSON.stringify({ servers: list }));
    return describeTool(project, "messages", fail);
  };
  const agent = {
    id: "agent",
    name: "opencode",
    note: "webfetch and more",
    on: true,
    url: "http://a",
  };
  vi.stubEnv("CODEMODE_MCP_SERVERS", file);
  vi.stubEnv("CODEMODE_AGENT_SERVER", JSON.stringify(agent));
  try {
    const all = await describeWith(servers);
    expect(all.length).toBeLessThanOrEqual(4096);
    const named = [...all.matchAll(/^\/\/ (server_\d+)/gmu)].map(([, name]) => name);
    expect(named).toEqual(servers.filter(({ on }) => on).map(({ name }) => name.replace("-", "_")));

    expect(all).toMatch(/^\/\/ opencode/mu);

    const few = await describeWith(servers.slice(0, 2));
    expect(few).toContain("// opencode: webfetch and more");
    expect(few).toContain("// server_1: Notes, tasks and documents of team 1, with comments");
    expect(functionsOf(few)).toContain("api");
    vi.stubEnv("CODEMODE_AGENT_SERVER", "");
    expect(functionsOf(await describeWith([]))).not.toContain("api");
  } finally {
    vi.stubEnv("CODEMODE_AGENT_SERVER", "");
    vi.stubEnv("CODEMODE_MCP_SERVERS", "");
  }
}, 60_000);

test("the description leaves out what the user turned off", async () => {
  const settings = path.join(folder, "pi-agent-ide/extensions.json");
  await writeFile(settings, JSON.stringify({ disabled: ["ide.lsp", "ide.documentation"] }));
  try {
    const description = await describeTool(project, "messages", fail);
    expect(functionsOf(description)).not.toContain("lsp");
    expect(description).not.toContain("docs:");
    expect(description).toContain("github:");
  } finally {
    await rm(settings);
  }
}, 60_000);

test("each scheme that the description names shows its forms", async () => {
  const description = await describeTool(project, "messages", fail);
  const addresses = description.matchAll(/(?<![\w/.])(?!https?:|ssh:)[a-z]+:(?=[\w/])/gu);
  const schemes = new Set([...addresses].map(([scheme]) => scheme));
  expect([...schemes]).toEqual(
    expect.arrayContaining(["github:", "linear:", "docs:", "task:", "memory:"]),
  );

  const chat = await openChat({ cwd: project, sessionId: "schemes", onError: fail });
  try {
    for (const scheme of schemes) {
      const { content, isError } = await chat.run({ id: scheme, code: `return read("${scheme}")` });
      expect(isError, JSON.stringify(content)).toBe(false);
    }
  } finally {
    await chat.close();
  }
}, 60_000);
