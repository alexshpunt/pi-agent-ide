import { ResourceError } from "pi-agent-ide/api/resource";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLinear } from "#agent-data-tests/fake-linear.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { LinearTaskProvider } from "#agent-data/linear/provider.ts";
import type { TaskProvider } from "#agent-data/providers.ts";
import { parseTaskAddress } from "#agent-data/task-state/address.ts";
import {
  createEditorResolver,
  createReadResolver,
  createSearchResolver,
  executeWrite,
} from "#agent-data/task-state/resources.ts";
import { resourceFailure, TaskState } from "#agent-data/task-state/service.ts";

const call = { cwd: "/project" };

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const failure = resourceFailure(error, "task://X-1");
    if (failure instanceof ResourceError) return failure.code;
    throw error;
  }
  return "resolved";
}

interface Kit {
  readonly tasks: TaskProvider | undefined;
  readonly prefix: string;
  readonly state: TaskState;
  readonly dispose: () => Promise<void>;
}

async function openKit(
  mode: "local" | "linear" | "default" | "failing",
  failing?: FakeLinear,
): Promise<Kit> {
  const { folder, dispose } = await temporaryFolder("task-cards");
  const local = createLocalProviders({ folder, taskPrefix: "APP" });
  const linear = failing ?? new FakeLinear("FAKE");
  const tasks =
    mode === "local"
      ? local.tasks
      : mode === "default"
        ? undefined
        : new LinearTaskProvider({ team: "FAKE", operations: linear });
  const state = new TaskState(
    () =>
      Promise.resolve({
        key: mode,
        state: local.state,
        milestones: local.milestones,
        ...(tasks ? { tasks } : {}),
      }),
    () => "host/session",
  );
  return { tasks, prefix: mode === "local" ? "APP" : "FAKE", state, dispose };
}

describe("task writes that Linear saved only in part", () => {
  it.each(["create", "field"] as const)(
    "says what was left out after a %s, even without a whole issue in the reply",
    async (write) => {
      const linear = new FakeLinear("FAKE");
      const kit = await openKit("failing", linear);
      try {
        const create = () =>
          executeWrite(kit.state, call, { path: "task://new", content: '{"title":"Partial"}' });
        if (write === "field") await create();
        const invoke = linear.invoke.bind(linear);
        linear.invoke = async (operation, input) => {
          const receipt = await invoke(operation, input);
          if (operation !== "save_issue") return receipt;
          const { id } = receipt.data as { id: string };
          return { ...receipt, data: { id, uuid: "uuid", incomplete: "Not saved: the labels." } };
        };

        const result = await (write === "create"
          ? create()
          : executeWrite(kit.state, call, { path: "task://FAKE-1/status", content: "Done" }));

        expect(result.source).toBe(write === "create" ? "task://FAKE-1" : "task://FAKE-1/status");
        expect(result.summary).toContain("Not saved: the labels.");
      } finally {
        await kit.dispose();
      }
    },
  );
});

describe.each(["local", "linear"] as const)("task cards on the %s provider", (mode) => {
  const disposers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
  });
  async function setup() {
    const kit = await openKit(mode);
    disposers.push(kit.dispose);
    return kit;
  }
  async function create(kit: Kit, body: Record<string, unknown>) {
    const result = await executeWrite(kit.state, call, {
      path: "task://new",
      content: JSON.stringify(body),
    });
    return String(result.script.id);
  }

  it("creates a task from JSON and shows the card with its memory and comments", async () => {
    const kit = await setup();
    const id = await create(kit, {
      title: "Fix the parser",
      description: "It drops quotes.",
      labels: ["bug"],
    });
    expect(id).toBe(`${kit.prefix}-1`);
    await executeWrite(kit.state, call, { path: `task://${id}/milestones/new`, content: "Began" });
    await executeWrite(kit.state, call, { path: `task://${id}/comments/new`, content: "A note" });
    const overview = await kit.state.overview(call, id);
    expect(overview).toContain("Fix the parser");
    expect(overview).toContain("bug");
    expect(overview).toContain("It drops quotes.");
    expect(overview).toContain("Began");
    expect(overview).toContain("A note");
    expect(await kit.state.cards.comments(call, id, `task://${id}/comments`)).toContain("A note");
  });

  it("edits fields like files and refuses a stale description write", async () => {
    const kit = await setup();
    const id = await create(kit, { title: "Old", labels: ["a"] });
    const read = createReadResolver(kit.state);
    const editor = createEditorResolver(kit.state);
    const resolved = await read.tryResolve(`task://${id}/title`, call);
    if (resolved.kind !== "resolved" || !resolved.resource.read) throw new Error("not resolved");
    expect(await resolved.resource.read({})).toEqual([{ type: "text", text: "Old" }]);
    const status = await executeWrite(kit.state, call, {
      path: `task://${id}/status`,
      content: "Done\n",
    });
    expect(status.data).toMatchObject({ kind: "task-field", effect: "applied", unchanged: false });
    await executeWrite(kit.state, call, { path: `task://${id}/title`, content: "New\n" });
    await executeWrite(kit.state, call, { path: `task://${id}/labels`, content: "b\nc\n" });
    expect(await kit.tasks?.get(id)).toMatchObject({
      title: "New",
      status: "Done",
      labels: ["b", "c"],
    });
    // Appending a label with the editor resolves the file and saves on its version.
    const labels = await editor.tryResolve(`task://${id}/labels`, call);
    if (labels.kind !== "resolved" || !labels.resource.write) throw new Error("not resolved");
    await labels.resource.write([{ type: "text", text: "b\nc\nd\n" }], {});
    expect((await kit.tasks?.get(id))?.labels).toEqual(["b", "c", "d"]);
    // A description write needs a read, and a foreign change after it conflicts.
    const description = `task://${id}/description`;
    expect(await code(executeWrite(kit.state, call, { path: description, content: "x" }))).toBe(
      "TASK_MEMORY_READ_FIRST",
    );
    const opened = await editor.tryResolve(description, call);
    if (opened.kind !== "resolved" || !opened.resource.write) throw new Error("not resolved");
    await kit.tasks?.update(id, { title: "Foreign" });
    expect(await code(opened.resource.write([{ type: "text", text: "mine" }], {}))).toBe(
      "TASK_MEMORY_CONFLICT",
    );
    await read.tryResolve(description, call).then((attempt) => {
      if (attempt.kind !== "resolved" || !attempt.resource.read) throw new Error("not resolved");
      return attempt.resource.read({});
    });
    expect(
      (await executeWrite(kit.state, call, { path: description, content: "Fresh body" })).data,
    ).toMatchObject({ effect: "applied", unchanged: false });
    expect((await kit.tasks?.get(id))?.description).toBe("Fresh body");
  });

  it("refuses invalid fields with their own code and clears the assignee", async () => {
    const kit = await setup();
    const id = await create(kit, { title: "T", assignee: "alex" });
    expect(
      await code(
        executeWrite(kit.state, call, { path: `task://${id}/title`, content: "two\nlines" }),
      ),
    ).toBe("TASK_INVALID_FIELD");
    expect(
      await code(executeWrite(kit.state, call, { path: "task://new", content: "not json" })),
    ).toBe("TASK_INVALID_FIELD");
    expect(
      await code(
        executeWrite(kit.state, call, { path: "task://new", content: '{"title":"x","bogus":1}' }),
      ),
    ).toBe("TASK_INVALID_FIELD");
    await executeWrite(kit.state, call, { path: `task://${id}/assignee`, content: "" });
    expect((await kit.tasks?.get(id))?.assignee).toBeUndefined();
    expect(
      await code(
        executeWrite(kit.state, call, { path: `task://${prefixed(kit, 99)}/title`, content: "x" }),
      ),
    ).toBe("TASK_ISSUE_NOT_FOUND");
  });

  it("lists with filters and pages, and searches by words", async () => {
    const kit = await setup();
    const first = await create(kit, { title: "Alpha parser", status: "Done", labels: ["bug"] });
    await create(kit, { title: "Beta renderer", labels: ["feature"] });
    const third = await create(kit, { title: "Gamma parser", labels: ["bug"] });
    const all = await kit.state.cards.list(call, parseList("task://"));
    expect(all.indexOf(third)).toBeLessThan(all.indexOf(first));
    const filtered = await kit.state.cards.list(call, parseList("task://?label=bug&status=Done"));
    expect(filtered).toContain(first);
    expect(filtered).not.toContain(third);
    const paged = await kit.state.cards.list(call, parseList("task://?limit=2"));
    expect(paged).toContain("task://?limit=2&cursor=");
    const resolver = createSearchResolver(kit.state);
    const found = await resolver.tryResolve({ query: "parser", path: "task://" }, call);
    if (found.kind !== "resolved") throw new Error("not resolved");
    const text = JSON.stringify(await resolver.format(found.payload, call));
    expect(text).toContain(first);
    expect(text).toContain(third);
    expect(text).not.toContain("Beta");
    expect(await resolver.tryResolve({ query: "parser", path: "src" }, call)).toEqual({
      kind: "not-handled",
    });
  });

  it("gives the complete texts of the tasks that a query finds", async () => {
    const kit = await setup();
    const id = await create(kit, {
      title: "Fix the parser",
      description: "It drops quotes.\nOnly in strings.",
    });
    await create(kit, { title: "Beta renderer" });
    const { cards } = kit.state;
    expect(await cards.list(call, parseList("task://?query=PARSER%20strings"))).toBe(
      `task://${id}/title:1:Fix the parser\n` +
        `task://${id}/description:1:It drops quotes.\n` +
        `task://${id}/description:2:Only in strings.\n`,
    );
    expect(await cards.list(call, parseList("task://?query=parser&status=Done"))).toBe("");
  });
});

it("says that a text is cut when Linear gives only its start", async () => {
  const linear = new FakeLinear("FAKE");
  const kit = await openKit("failing", linear);
  try {
    await executeWrite(kit.state, call, {
      path: "task://new",
      content: JSON.stringify({ title: "Long", description: "Start and end" }),
    });
    const invoke = linear.invoke.bind(linear);
    linear.invoke = async (operation, input) => {
      const receipt = await invoke(operation, input);
      if (operation !== "list_issues") return receipt;
      const { issues } = receipt.data as { issues: Record<string, unknown>[] };
      const description = "Start… (truncated, use `get_issue` for full description)";
      return { ...receipt, data: { issues: issues.map((issue) => ({ ...issue, description })) } };
    };
    const texts = await kit.state.cards.list(call, parseList("task://?query=long"));
    expect(texts).toMatch(/^task:\/\/FAKE-1\/description:1:Start….*task:\/\/FAKE-1\/description/mu);
    expect(texts).not.toContain("get_issue");
  } finally {
    await kit.dispose();
  }
});

function prefixed(kit: Kit, number: number): string {
  return `${kit.prefix}-${number}`;
}

function parseList(source: string) {
  const address = parseTaskAddress(source);
  if (address?.kind !== "list") throw new Error("not a list address");
  return address;
}

describe("task cards when the tasks domain is not served here", () => {
  it("keeps the overview of today and refuses card operations with one code", async () => {
    const kit = await openKit("default");
    try {
      expect(await kit.state.overview(call, "APP-1")).toContain("APP-1");
      for (const path of ["task://new", "task://APP-1/title", "task://APP-1/comments/new"])
        expect(await code(executeWrite(kit.state, call, { path, content: '{"title":"x"}' }))).toBe(
          "TASK_PROVIDER_NOT_CONFIGURED",
        );
      expect(await code(kit.state.cards.list(call, parseList("task://")))).toBe(
        "TASK_PROVIDER_NOT_CONFIGURED",
      );
    } finally {
      await kit.dispose();
    }
  });
});

describe("task cards when the task provider fails", () => {
  it("shows the task memory with the reason instead of the card", async () => {
    const linear = new FakeLinear("FAKE");
    const kit = await openKit("failing", linear);
    try {
      await executeWrite(kit.state, call, {
        path: "task://FAKE-1/state",
        content: "Current step: one",
      });
      linear.failNext = { effect: "not-applied", error: "LINEAR_AUTH_REQUIRED" };
      const overview = await kit.state.overview(call, "FAKE-1");
      expect(overview).toContain("AGENT_DATA_UNAUTHORIZED");
      expect(overview).toContain("task://FAKE-1/state: v1");
      const missing = await kit.state.overview(call, "FAKE-1");
      expect(missing).toContain("task://FAKE-1/state: v1");
      expect(missing).not.toContain("AGENT_DATA_UNAUTHORIZED");
    } finally {
      await kit.dispose();
    }
  });
});
