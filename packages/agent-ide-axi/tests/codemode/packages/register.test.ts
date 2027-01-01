import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { type Chat, openChat } from "#src/codemode/chat.ts";
import { describeTool } from "#src/codemode/describe-tool.ts";
import { PUBLIC_API } from "#src/codemode/packages/public-api.ts";
import { registerPackages } from "#src/codemode/packages/register.ts";
import { ScriptHost } from "#src/codemode/script-host.ts";

const repository = import.meta.dirname.split(`${path.sep}packages${path.sep}`)[0] ?? "";
let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "script-packages-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", folder);
  vi.stubEnv("HOME", folder);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

const fail = (error: unknown): never => {
  throw error;
};

/** Installs packages next to the settings of Pi. The names of their files are the keys. */
async function install(packages: Record<string, Record<string, string>>): Promise<void> {
  for (const [name, files] of Object.entries(packages)) {
    await mkdir(path.join(folder, name));
    for (const [file, text] of Object.entries(files))
      await writeFile(path.join(folder, name, file), text);
  }
  await writeFile(
    path.join(folder, "settings.json"),
    JSON.stringify({ packages: Object.keys(packages).map((name) => `./${name}`) }),
  );
}

/** The package that the documentation shows. */
async function documentedPackage(): Promise<Record<string, string>> {
  const guide = await readFile(path.join(repository, "docs/extensions.md"), "utf8");
  const blocks = guide.matchAll(/^`([\w.]+)`:\n\n```\w+\n(.*?)^```$/gmsu);
  return Object.fromEntries([...blocks].map(([, file = "", text = ""]) => [file, text]));
}

async function valueOf(chat: Chat, code: string): Promise<unknown> {
  const { content } = await chat.run({ id: "script", code: `return JSON.stringify(${code})` });
  const [result] = content;
  return JSON.parse(result?.type === "text" ? result.text : "") as unknown;
}

test("the package of the documentation gives its addresses to scripts and to the description", async () => {
  expect(await describeTool(folder, "messages", fail)).not.toContain("note:shopping");
  await install({ "my-notes": await documentedPackage() });
  await mkdir(path.join(folder, "notes"), { recursive: true });
  expect(await describeTool(folder, "messages", fail)).toContain("note:shopping");

  const chat = await openChat({ cwd: folder, sessionId: "notes", onError: fail });
  try {
    expect(await valueOf(chat, 'await write("note:milk", "one\\n")')).toBe(true);
    expect(
      await valueOf(chat, 'await edit("note:milk", (text) => text.replace("one", "two"))'),
    ).toBe(true);
    expect(await valueOf(chat, 'await read("note:milk")')).toBe("two\n");
    expect(await valueOf(chat, 'await read("note:")')).toContain("note:shopping");
  } finally {
    await chat.close();
  }
}, 60_000);

test("services have no addresses until a package adds them, and any package can", async () => {
  const before = await describeTool(folder, "messages", fail);
  expect(before).not.toContain("github:");
  expect(before).not.toContain("linear:");

  const source = (scheme: string) => ({
    "package.json": JSON.stringify({ name: scheme, codemode: "./index.ts" }),
    "index.ts": `import { type Host, registerSource } from "pi-agent-ide/api/source";
      export default (host: Host) => registerSource(host, {
        scheme: "${scheme}:", example: "${scheme}:one", help: "", read: async (address) => "own " + address,
      });`,
  });
  await install({ github: source("github"), linear: source("linear") });
  const chat = await openChat({ cwd: folder, sessionId: "own", onError: fail });
  try {
    expect(await valueOf(chat, 'await read("github:one")')).toBe("own github:one");
    expect(await valueOf(chat, 'await read("linear:one")')).toBe("own linear:one");
  } finally {
    await chat.close();
  }
}, 60_000);

test("an address without the slashes of its scheme does not reach the source", async () => {
  await install({
    wiki: {
      "package.json": JSON.stringify({ name: "wiki", codemode: "./index.ts" }),
      "index.ts": `import { type Host, registerSource } from "pi-agent-ide/api/source";
        export default (host: Host) => registerSource(host, {
          scheme: "wiki://", example: "wiki://home", help: "wiki://NAME is a page.",
          read: async (address) => address.slice("wiki://".length),
          write: async (address) => address,
        });`,
    },
  });
  const chat = await openChat({ cwd: folder, sessionId: "wiki", onError: fail });
  try {
    expect(await valueOf(chat, 'await read("wiki://home")')).toBe("home");
    for (const call of [
      'read("wiki:my-home")',
      'edit("wiki:my-home", () => "new")',
      'write("wiki:my-home", "new")',
    ]) {
      const { content, isError } = await chat.run({ id: call, code: `return ${call}` });
      expect(isError, call).toBe(true);
      expect(JSON.stringify(content)).toContain("wiki://");
    }
  } finally {
    await chat.close();
  }
}, 60_000);

test("a package that fails or hangs only loses its own addresses, and the agent gets the reason", async () => {
  const manifest = (name: string, codemode: unknown = "./index.ts") =>
    JSON.stringify({ name, codemode });
  await install({
    broken: {
      "package.json": manifest("broken"),
      "index.ts": 'export default () => { throw new Error("no key"); };',
    },
    hanging: {
      "package.json": manifest("hanging"),
      "index.ts": "export default () => new Promise(() => {});",
    },
    "without-file": { "package.json": manifest("without-file", { file: "index.ts" }) },
    "without-function": {
      "package.json": manifest("without-function"),
      "index.ts": "export const notes: number = 1;",
    },
    "only-pi": { "package.json": JSON.stringify({ name: "only-pi" }) },
    good: {
      "package.json": manifest("good"),
      "index.ts": `import type { Host } from "pi-agent-ide/api/source";
        export default (host: Host) => host.events.emit("good", undefined);`,
    },
  });
  const host = new ScriptHost({ cwd: folder, sessionId: "test", onError: fail });
  const good = vi.fn();
  host.events.on("good", good);

  await registerPackages(host, 1_000);

  expect(good).toHaveBeenCalledOnce();
  const reasons = host.takeMessages().map(({ content }) => content);
  expect(reasons).toHaveLength(4);
  for (const reason of [/broken.*no key/su, /hanging/u, /without-file/u, /without-function/u])
    expect(reasons).toContainEqual(expect.stringMatching(reason));
}, 30_000);

test("a package can import all public modules that work without Pi", async () => {
  const manifest = JSON.parse(await readFile(path.join(repository, "package.json"), "utf8")) as {
    exports: Record<string, unknown>;
  };
  const needPi = new Set(["./api/approval", "./api/content"]);
  const names = Object.keys(manifest.exports).filter(
    (name) => name.startsWith("./api/") && !needPi.has(name),
  );
  expect(Object.keys(PUBLIC_API).toSorted()).toEqual(
    names.map((name) => name.replace(".", "pi-agent-ide")).toSorted(),
  );
});

test("the agent data gives tasks and memory to agents without Pi", async () => {
  const project = path.join(folder, "project");
  await mkdir(project);
  const domains = ["tasks", "state", "milestones", "memory"];
  const providers = Object.fromEntries(domains.map((domain) => [domain, "local"]));
  const config = path.join(folder, "data.json");
  const local = { folder: path.join(folder, "data"), taskPrefix: "APP" };
  await writeFile(config, JSON.stringify({ projects: { [project]: { providers, local } } }));
  vi.stubEnv("PI_AGENT_DATA_CONFIG", config);
  await writeFile(
    path.join(folder, "settings.json"),
    JSON.stringify({ packages: [path.join(repository, "integrations/agent-data")] }),
  );
  expect(await describeTool(project, "messages", fail)).toMatch(/task:\/\/.*memory:\/\//u);

  const chat = await openChat({ cwd: project, sessionId: "data", onError: fail });
  try {
    expect(await valueOf(chat, 'await write("task://new", \'{"title":"First"}\')')).toBe(
      "task://APP-1",
    );
    await valueOf(chat, 'await write("task://APP-1/state", "one\\n")');
    await valueOf(chat, 'await edit("task://APP-1/state", (text) => text.replace("one", "two"))');
    expect(await valueOf(chat, 'await read("task://APP-1/state")')).toContain("two");
    expect(await valueOf(chat, 'await read("task:")')).toContain("task://new");
    expect(await valueOf(chat, 'await read("memory:")')).toContain("memory://?query=");
    // Without the store, this throws.
    expect(await valueOf(chat, 'await read("memory://")')).toEqual(expect.any(String));
  } finally {
    await chat.close();
  }
}, 60_000);

test("the agent gets the reason when the memory of the project does not open", async () => {
  const config = path.join(folder, "data.json");
  await writeFile(config, "{ broken");
  vi.stubEnv("PI_AGENT_DATA_CONFIG", config);
  await writeFile(
    path.join(folder, "settings.json"),
    JSON.stringify({ packages: [path.join(repository, "integrations/agent-data")] }),
  );
  const onError = vi.fn();
  const chat = await openChat({ cwd: folder, sessionId: "broken", onError });
  try {
    const result = await chat.run({ id: "script", code: 'return read("memory://")' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("MEMORY_UNAVAILABLE");
    expect(await describeTool(folder, "messages", onError)).not.toContain("memory:");
    expect(onError).toHaveBeenCalled();
  } finally {
    await chat.close();
  }
}, 60_000);
