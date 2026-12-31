import type { ResourceResolver } from "pi-agent-resource";
import { expect, test } from "vitest";

import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadCompletionEvent,
  type ReadPluginApi,
} from "#src/api/read-plugin.ts";
import { createReadPlugins, type ReadPlugins } from "#src/core/plugins.ts";
import { createReadTool } from "#src/core/read-tool.ts";

/** A resolver that answers with its own name for the sources it knows. */
function resolverOf(id: string, knows: (source: string) => boolean = () => true): ResourceResolver {
  return {
    id,
    async tryResolve(source) {
      if (!knows(source)) return { kind: "not-handled" };
      if (source.endsWith("missing"))
        return { kind: "failed", error: new Error("Source not found.") };
      return {
        kind: "resolved",
        resource: {
          source: `/workspace/${source}`,
          read: async () => [{ type: "text", text: `${id}\nsecond` }],
        },
      };
    },
  };
}

const add = (plugins: ReadPlugins, id: string, setup: (api: ReadPluginApi) => void) =>
  plugins.register({ protocol: READ_PROTOCOL, apiVersion: READ_API_VERSION, id, setup });

async function readWith(setup: (api: ReadPluginApi) => void) {
  const plugins = createReadPlugins();
  await add(plugins, "fixture", setup);
  const tool = createReadTool(plugins, async () => {});
  return {
    plugins,
    tool,
    read: async (request: { path: string; filter?: string }, signal?: AbortSignal) =>
      (await tool.execute("call", request, signal, undefined, { cwd: "/workspace" } as never))
        .structuredContent,
  };
}

test("the first resolver in the order of priority that knows a source reads it", async () => {
  const { plugins, read, tool } = await readWith((api) => {
    api.addResolver({ resolver: resolverOf("files"), priority: 10 });
    api.addResolver({
      resolver: resolverOf("notes", (source) => source.startsWith("note:")),
      example: "note:today",
    });
  });
  await add(plugins, "late", (api) => api.addResolver({ resolver: resolverOf("late") }));

  expect(await read({ path: "note:a" })).toEqual({ text: "notes\nsecond" });
  expect(await read({ path: "a.txt" })).toEqual({ text: "late\nsecond" });
  expect(tool.description).toContain("note:today");
});

test("with many sources the description names each one in a short form", async () => {
  const names = Array.from({ length: 30 }, (_, index) => `service${index}`);
  const { tool } = await readWith((api) => {
    api.addResolver({ resolver: resolverOf("web"), example: "https://example.com/page" });
    for (const name of names)
      api.addResolver({
        resolver: resolverOf(name),
        example: `${name}:some/long/address`,
        help: `${name}:`,
      });
  });
  expect(tool.description).toContain("https://example.com/page");
  expect(tool.description).not.toContain("some/long/address");
  for (const name of names) expect(tool.description).toContain(`${name}:`);
});

test("a listener sees each successful read, and its error changes nothing", async () => {
  const events: ReadCompletionEvent[] = [];
  const { read } = await readWith((api) => {
    api.addResolver({ resolver: resolverOf("files") });
    api.addResourceGuard({
      id: "deny",
      guard: ({ resourceSource }) =>
        resourceSource.endsWith("secret")
          ? { kind: "rejected", reason: "private" }
          : { kind: "accepted" },
    });
    api.onDidRead(() => {
      throw new Error("broken listener");
    });
    api.onDidRead((event) => void events.push(event));
  });

  expect(await read({ path: "a.txt" })).toEqual({ text: "files\nsecond" });
  await read({ path: "a.txt", filter: "() => true" });
  expect(await read({ path: "secret" })).toEqual({ failed: "secret: private" });
  expect(await read({ path: "missing" })).toEqual({ failed: "Source not found." });

  const event = {
    toolCallId: "call",
    cwd: "/workspace",
    requestedSource: "a.txt",
    resourceSource: "/workspace/a.txt",
    resolvedBy: "files",
  };
  expect(events).toEqual([
    { ...event, complete: true },
    { ...event, complete: false },
  ]);
});

test("a cancelled read ends with the reason of the caller", async () => {
  const controller = new AbortController();
  const reason = new Error("Caller stopped reading");
  const { read } = await readWith((api) => {
    api.addResolver({
      resolver: {
        id: "slow",
        async tryResolve() {
          controller.abort(reason);
          return { kind: "failed", error: new Error("aborted") };
        },
      },
    });
  });

  await expect(read({ path: "a.txt" }, controller.signal)).rejects.toBe(reason);
});

test("a plugin that fails to set up adds nothing and may try again", async () => {
  const plugins = createReadPlugins();
  const failing = add(plugins, "fixture", (api) => {
    api.addResolver({ resolver: resolverOf("files") });
    throw new Error("no connection");
  });

  await expect(failing).rejects.toThrow("no connection");
  expect(plugins.resolvers).toEqual([]);
  await add(plugins, "fixture", (api) => api.addResolver({ resolver: resolverOf("files") }));
  expect(plugins.resolvers).toHaveLength(1);
  await expect(
    add(plugins, "other", (api) => api.addResolver({ resolver: resolverOf("files") })),
  ).rejects.toThrow("files");
});
