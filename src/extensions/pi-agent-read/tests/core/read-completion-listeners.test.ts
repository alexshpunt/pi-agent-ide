import { DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import type { ResourceResolver } from "pi-agent-resource";
import { expect, test } from "vitest";

import { READ_API_VERSION, READ_PROTOCOL } from "#src/api/plugin-protocol.ts";
import type { ReadCompletionEvent, ReadCompletionListener } from "#src/api/tools/read.ts";
import { createReadCore, type ReadCore } from "#src/core/read-core.ts";

const fileText = "alpha\nbravo\ncharlie\n";

function fixtureResolver(text: string): ResourceResolver {
  return {
    id: "fixture",
    async tryResolve(source) {
      if (source.endsWith("missing"))
        return { kind: "failed", error: new Error("Source not found.") };
      return {
        kind: "resolved",
        resource: {
          source: `/workspace/${source}`,
          read: async () => [{ type: "text", text }],
        },
      };
    },
  };
}

async function readCoreWith(
  listeners: ReadCompletionListener[],
  options: { text?: string; denied?: string } = {},
): Promise<ReadCore> {
  const core = createReadCore("compact", (id) => id.startsWith("codemode/"));
  await core.registerPlugin({
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "fixture",
    setup(api) {
      api.addResolver({ resolver: fixtureResolver(options.text ?? fileText) });
      if (options.denied !== undefined) {
        const denied = options.denied;
        api.addResourceGuard({
          id: "deny",
          guard: (event) =>
            event.resourceSource.endsWith(denied)
              ? { kind: "rejected", reason: "private" }
              : { kind: "accepted" },
        });
      }
      for (const listener of listeners) api.onDidRead(listener);
    },
  });
  return core;
}

function execute(
  core: ReadCore,
  id: string,
  parameters: { path: string | string[]; offset?: number; limit?: number },
) {
  return core.read.tool.execute(id, parameters, undefined, undefined, {
    cwd: "/workspace",
  } as never);
}

test("a listener sees the resolved Resource of a direct Read", async () => {
  const events: ReadCompletionEvent[] = [];
  const core = await readCoreWith([(event) => void events.push(event)]);
  try {
    await execute(core, "call-1", { path: "notes.txt" });
    await execute(core, "call-2", { path: "notes.txt", offset: 2, limit: 1 });
    expect(events).toEqual([
      {
        toolCallId: "call-1",
        cwd: "/workspace",
        nested: false,
        requestedSource: "notes.txt",
        resourceSource: "/workspace/notes.txt",
        resolvedBy: "fixture",
        request: { path: "notes.txt" },
        text: { startLine: 1, endLine: 3, totalLines: 3, complete: true },
      },
      expect.objectContaining({
        toolCallId: "call-2",
        text: { startLine: 2, endLine: 2, totalLines: 3, complete: false },
      }),
    ]);
  } finally {
    await core.read.dispose();
  }
});

test("a listener sees each successful source of an array Read and Reads issued by other tools", async () => {
  const events: ReadCompletionEvent[] = [];
  const core = await readCoreWith([(event) => void events.push(event)]);
  try {
    await execute(core, "list", { path: ["a.md", "missing", "b.md"] });
    await execute(core, "codemode/1", { path: "c.md" });
    expect(
      events.map(({ toolCallId, resourceSource, nested }) => [toolCallId, resourceSource, nested]),
    ).toEqual([
      ["list", "/workspace/a.md", false],
      ["list", "/workspace/b.md", false],
      ["codemode/1", "/workspace/c.md", true],
    ]);
  } finally {
    await core.read.dispose();
  }
});

test("failed and denied Reads and internal reads by other tools are not reported", async () => {
  const events: ReadCompletionEvent[] = [];
  const core = await readCoreWith([(event) => void events.push(event)], { denied: "secret.md" });
  try {
    await execute(core, "failed", { path: "missing" });
    const denied = await execute(core, "denied", { path: "secret.md" });
    expect(denied.isError).toBe(true);
    await core.read.execute({ path: "internal.md" }, { cwd: "/workspace" });
    expect(events).toEqual([]);
  } finally {
    await core.read.dispose();
  }
});

test("a throwing listener changes neither the result nor the other listeners", async () => {
  const seen: string[] = [];
  const core = await readCoreWith([
    () => {
      throw new Error("observer bug");
    },
    async () => Promise.reject(new Error("async observer bug")),
    (event) => void seen.push(event.resourceSource),
  ]);
  try {
    const result = await execute(core, "call", { path: "notes.txt" });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: fileText }]);
    expect(seen).toEqual(["/workspace/notes.txt"]);
  } finally {
    await core.read.dispose();
  }
});

test("a Read cut to the model's budget reports the last line it shows", async () => {
  const lines = Array.from({ length: DEFAULT_MAX_LINES + 500 }, (_, index) => `line ${index + 1}`);
  const events: ReadCompletionEvent[] = [];
  const core = await readCoreWith([(event) => void events.push(event)], {
    text: `${lines.join("\n")}\n`,
  });
  try {
    await execute(core, "call", { path: "long.txt" });
    expect(events[0]?.text).toEqual({
      startLine: 1,
      endLine: DEFAULT_MAX_LINES,
      totalLines: lines.length,
      complete: false,
    });
  } finally {
    await core.read.dispose();
  }
});
