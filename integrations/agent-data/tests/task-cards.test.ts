import { ResourceError } from "pi-agent-ide/api/resource";
import { afterEach, describe, expect, it } from "vitest";
import { FakeLinear } from "#agent-data-tests/fake-linear.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { LinearTaskProvider } from "#agent-data/linear/provider.ts";
import type { TaskProvider } from "#agent-data/providers.ts";
import { parseTaskAddress } from "#agent-data/task-state/address.ts";
import { resourceFailure, TaskState } from "#agent-data/task-state/service.ts";
import { taskSource } from "#agent-data/task-state/source.ts";

const call = { cwd: "/project" };

const readText = (state: TaskState, address: string) => taskSource(state).read(address, call);
/** Without `before`, the text is replaced without a look at it. */
const writeText = async (state: TaskState, address: string, text: string, before?: string) =>
  taskSource(state).write?.(address, text, before, call);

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
        const create = () => writeText(kit.state, "task://new", '{"title":"Partial"}');
        if (write === "field") await create();
        const invoke = linear.invoke.bind(linear);
        linear.invoke = async (operation, input) => {
          const receipt = await invoke(operation, input);
          if (operation !== "save_issue") return receipt;
          const { id } = receipt.data as { id: string };
          return { ...receipt, data: { id, uuid: "uuid", incomplete: "Not saved: the labels." } };
        };

        const written =
          write === "create" ? create() : writeText(kit.state, "task://FAKE-1/status", "Done");

        await expect(written).rejects.toMatchObject({
          code: "TASK_MEMORY_FUNCTION_FAILED",
          effect: "applied",
          metadata: {
            providerReason: expect.stringMatching(/FAKE-1.*Not saved: the labels\./su) as unknown,
          },
        });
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
    const address = await writeText(kit.state, "task://new", JSON.stringify(body));
    return String(address).replace("task://", "");
  }

  it("creates a task from JSON and shows the card with its memory and comments", async () => {
    const kit = await setup();
    const id = await create(kit, {
      title: "Fix the parser",
      description: "It drops quotes.",
      labels: ["bug"],
    });
    expect(id).toBe(`${kit.prefix}-1`);
    await writeText(kit.state, `task://${id}/milestones/new`, "Began");
    await writeText(kit.state, `task://${id}/comments/new`, "A note");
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
    expect(await readText(kit.state, `task://${id}/title`)).toBe("Old");
    await writeText(kit.state, `task://${id}/status`, "Done\n");
    await writeText(kit.state, `task://${id}/title`, "New\n");
    await writeText(kit.state, `task://${id}/labels`, "b\nc\n");
    expect(await kit.tasks?.get(id)).toMatchObject({
      title: "New",
      status: "Done",
      labels: ["b", "c"],
    });
    await writeText(
      kit.state,
      `task://${id}/labels`,
      "b\nc\nd\n",
      await readText(kit.state, `task://${id}/labels`),
    );
    expect((await kit.tasks?.get(id))?.labels).toEqual(["b", "c", "d"]);
    // A description write needs a read, and a foreign change after it conflicts.
    const description = `task://${id}/description`;
    expect(await code(writeText(kit.state, description, "x"))).toBe("TASK_MEMORY_READ_FIRST");
    const before = await readText(kit.state, description);
    await kit.tasks?.update(id, { description: "Foreign" });
    expect(await code(writeText(kit.state, description, "mine", before))).toBe(
      "TASK_MEMORY_CONFLICT",
    );
    expect(await code(writeText(kit.state, description, "mine"))).toBe("TASK_MEMORY_CONFLICT");
    await readText(kit.state, description);
    await writeText(kit.state, description, "Fresh body");
    expect((await kit.tasks?.get(id))?.description).toBe("Fresh body");
  });

  it("refuses invalid fields with their own code and clears the assignee", async () => {
    const kit = await setup();
    const id = await create(kit, { title: "T", assignee: "alex" });
    expect(await code(writeText(kit.state, `task://${id}/title`, "two\nlines"))).toBe(
      "TASK_INVALID_FIELD",
    );
    expect(await code(writeText(kit.state, "task://new", "not json"))).toBe("TASK_INVALID_FIELD");
    expect(await code(writeText(kit.state, "task://new", '{"title":"x","bogus":1}'))).toBe(
      "TASK_INVALID_FIELD",
    );
    await writeText(kit.state, `task://${id}/assignee`, "");
    expect((await kit.tasks?.get(id))?.assignee).toBeUndefined();
    expect(await code(writeText(kit.state, `task://${prefixed(kit, 99)}/title`, "x"))).toBe(
      "TASK_ISSUE_NOT_FOUND",
    );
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
        expect(await code(writeText(kit.state, path, '{"title":"x"}'))).toBe(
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
      await writeText(kit.state, "task://FAKE-1/state", "Current step: one");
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
