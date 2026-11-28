import { ResourceError } from "pi-agent-ide/api/resource";
import { afterEach, describe, expect, it } from "vitest";
import { FakeBackend } from "#agent-data-tests/fake-backend.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";
import { parseTaskAddress, type SectionAddress } from "#agent-data/task-state/address.ts";
import { formatOverview, syncStatus } from "#agent-data/task-state/format.ts";
import {
  createEditorResolver,
  executeWrite,
  isWholeTaskObjectCall,
} from "#agent-data/task-state/resources.ts";
import {
  resourceFailure,
  TaskState,
  type TaskStateStores,
} from "#agent-data/task-state/service.ts";

const call = { cwd: "/project" };
const section = (value: string) => parseTaskAddress(value) as SectionAddress;

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const failure = resourceFailure(error, "task://LPT-7");
    if (failure instanceof ResourceError) return failure.code;
    throw error;
  }
  return "resolved";
}

describe("parseTaskAddress", () => {
  it.each([
    ["task://lpt-7", { kind: "overview", identifier: "LPT-7", source: "task://LPT-7" }],
    ["task://LPT-7/", { kind: "overview", identifier: "LPT-7", source: "task://LPT-7" }],
    ["task://APP-12/state", { kind: "section", section: "state", source: "task://APP-12/state" }],
    ["task://LPT-7/my-notes2", { kind: "section", section: "my-notes2" }],
    [
      "task://LPT-7/state/history",
      { kind: "history", section: "state", source: "task://LPT-7/state/history" },
    ],
    [
      "task://LPT-7/state/v12",
      { kind: "version", section: "state", version: 12, source: "task://LPT-7/state/v12" },
    ],
    ["task://LPT-7/milestones", { kind: "milestones", source: "task://LPT-7/milestones" }],
    [
      "task://LPT-7/milestones/new",
      { kind: "milestone-new", source: "task://LPT-7/milestones/new" },
    ],
    ["task://LPT-7/sync", { kind: "sync", source: "task://LPT-7/sync" }],
    ["task://", { kind: "list", filter: {}, source: "task://" }],
    [
      "task://?status=Done&label=bug&limit=5&query=two%20words",
      {
        kind: "list",
        filter: { status: "Done", label: "bug", limit: 5, query: "two words" },
        source: "task://?status=Done&label=bug&query=two+words&limit=5",
      },
    ],
    ["task://NEW", { kind: "task-new", source: "task://new" }],
    ["task://lpt-7/title", { kind: "field", field: "title", source: "task://LPT-7/title" }],
    ["task://LPT-7/labels", { kind: "field", field: "labels" }],
    ["task://LPT-7/description", { kind: "field", field: "description" }],
    ["task://LPT-7/comments", { kind: "comments", source: "task://LPT-7/comments" }],
    ["task://LPT-7/comments/new", { kind: "comment-new", source: "task://LPT-7/comments/new" }],
  ])("%s", (value, expected) => expect(parseTaskAddress(value)).toMatchObject(expected));

  it.each([
    "task://?unknown=1",
    "task://?limit=0",
    "task://?limit=251",
    "task://?status=a&status=b",
    "task://new?x=1",
    "task://LPT-7?status=Done",
    "task://LPT-7/title/more",
    "task://LPT-7/comments/old",
    "task://LPT",
    "task://LPT-0",
    "task://7-LPT",
    "task://LPT-7/State",
    "task://LPT-7/1state",
    "task://LPT-7/state/v0",
    "task://LPT-7/state/other",
    "task://LPT-7/sync/now",
    "task://LPT-7/milestones/old",
    "task://LPT-7/state/v1/x",
    `task://LPT-7/${"a".repeat(41)}`,
    "linear://LPT-7",
  ])("rejects %s", (value) => expect(parseTaskAddress(value)).toBeUndefined());
});

interface Kit {
  readonly stores: TaskStateStores;
  /** Save a section as another agent would, behind the domain layer. */
  readonly foreignWrite: (name: string, body: string, expected: number) => Promise<unknown>;
  readonly dispose: () => Promise<void>;
  readonly backend?: FakeBackend;
}

const kits: readonly { label: string; open: () => Promise<Kit> }[] = [
  {
    label: "Supabase provider",
    open() {
      const backend = new FakeBackend();
      backend.linear.set("LPT-7", "11111111-1111-4111-8111-111111111111");
      const providers = createSupabaseProviders({ backend });
      const stores = { key: "s", state: providers.state, milestones: providers.milestones };
      return Promise.resolve({
        stores,
        backend,
        foreignWrite: (name, body, expected) =>
          providers.state.writeSection("LPT-7", name, body, {
            expectedVersion: expected,
            author: "other",
          }),
        dispose: () => Promise.resolve(),
      });
    },
  },
  {
    label: "local provider",
    async open() {
      const { folder, dispose } = await temporaryFolder("task-state");
      const providers = createLocalProviders({ folder, taskPrefix: "LPT" });
      return {
        stores: { key: "l", state: providers.state, milestones: providers.milestones },
        foreignWrite: (name, body, expected) =>
          providers.state.writeSection("LPT-7", name, body, {
            expectedVersion: expected,
            author: "other",
          }),
        dispose,
      };
    },
  },
];

describe.each(kits)("task state on the $label", ({ open }) => {
  const disposers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
  });
  async function setup() {
    const kit = await open();
    disposers.push(kit.dispose);
    const state = new TaskState(
      () => Promise.resolve(kit.stores),
      () => "host/session",
    );
    return {
      kit,
      state,
      other: new TaskState(
        () => Promise.resolve(kit.stores),
        () => "other",
      ),
    };
  }

  it("a missing section reads empty and a write creates it", async () => {
    const { kit, state } = await setup();
    const address = section("task://LPT-7/state");
    expect(await state.readSection(call, address, { observe: true })).toEqual({
      body: "",
      version: 0,
    });
    expect(await state.writeWhole(call, address, "one")).toEqual({ version: 1, status: "ok" });
    expect((await kit.stores.state.readSection("LPT-7", "state"))?.updatedBy).toBe("host/session");
  });

  it("a whole write needs a read of an existing section and conflicts after a foreign save", async () => {
    const { kit, state, other } = await setup();
    const address = section("task://LPT-7/state");
    await state.writeWhole(call, address, "one");
    expect(await code(other.writeWhole(call, address, "theirs"))).toBe("TASK_MEMORY_READ_FIRST");
    await other.readSection(call, address, { observe: true });
    expect(await other.writeWhole(call, address, "two")).toEqual({ version: 2, status: "ok" });
    expect(await code(state.writeWhole(call, address, "stale"))).toBe("TASK_MEMORY_CONFLICT");
    expect((await kit.stores.state.readSection("LPT-7", "state"))?.body).toBe("two");
    await state.readSection(call, address, { observe: true });
    expect(await state.writeWhole(call, address, "three")).toEqual({ version: 3, status: "ok" });
    expect(await state.writeWhole(call, address, "three")).toEqual({
      version: 3,
      status: "unchanged",
    });
  });

  it("a new session forgets observed versions", async () => {
    const { state } = await setup();
    const address = section("task://LPT-7/state");
    await state.writeWhole(call, address, "one");
    state.resetSession();
    expect(await code(state.writeWhole(call, address, "two"))).toBe("TASK_MEMORY_READ_FIRST");
  });

  it("an edit saves only on the version it was based on", async () => {
    const { kit, state } = await setup();
    const address = section("task://LPT-7/state");
    await state.writeWhole(call, address, "one");
    expect(await state.saveEdit(call, address, "one\ntwo", 1)).toEqual({
      version: 2,
      status: "ok",
    });
    expect(await code(state.saveEdit(call, address, "lost", 1))).toBe("TASK_MEMORY_CONFLICT");
    expect((await kit.stores.state.readSection("LPT-7", "state"))?.body).toBe("one\ntwo");
  });

  it("keeps history and old versions", async () => {
    const { state } = await setup();
    const address = section("task://LPT-7/state");
    await state.writeWhole(call, address, "one");
    await state.saveEdit(call, address, "two", 1);
    const history = parseTaskAddress("task://LPT-7/state/history");
    const old = parseTaskAddress("task://LPT-7/state/v1");
    if (history?.kind !== "history" || old?.kind !== "version") throw new Error("bad address");
    expect(await state.history(call, history)).toContain("task://LPT-7/state/v2");
    expect(await state.version(call, old)).toBe("one");
    const missing = parseTaskAddress("task://LPT-7/state/v9");
    if (missing?.kind !== "version") throw new Error("bad address");
    expect(await code(state.version(call, missing))).toBe("TASK_MEMORY_VERSION_NOT_FOUND");
  });

  it("limits and validation", async () => {
    const { state } = await setup();
    expect(
      await code(state.writeWhole(call, section("task://LPT-7/state"), "x".repeat(200_001))),
    ).toBe("TASK_MEMORY_TOO_LARGE");
    for (const text of ["  \n", "x".repeat(4001)])
      expect(
        await code(state.addMilestone(call, "LPT-7", "task://LPT-7/milestones/new", text)),
      ).toBe("TASK_MEMORY_INVALID_MILESTONE");
  });

  it("write routes sections, milestones and sync", async () => {
    const { state } = await setup();
    expect(
      (await executeWrite(state, call, { path: "task://lpt-7/findings", content: "None yet." }))
        .summary,
    ).toBe("Saved task://LPT-7/findings as v1.");
    const added = await executeWrite(state, call, {
      path: "task://LPT-7/milestones/new",
      content: " Did a thing \n",
    });
    expect(added.data).toMatchObject({ kind: "task-memory-milestone", effect: "applied" });
    expect(await state.milestones(call, "LPT-7")).toContain("Did a thing");
    for (const path of [
      "task://LPT-7",
      "task://LPT-7/milestones",
      "task://LPT-7/findings/history",
      "task://LPT-7/findings/v1",
    ])
      expect(await code(executeWrite(state, call, { path, content: "x" }))).toBe(
        "TASK_MEMORY_READ_ONLY",
      );
    expect(await code(executeWrite(state, call, { path: "task://LPT-7/Bad", content: "x" }))).toBe(
      "TASK_MEMORY_INVALID_ADDRESS",
    );
    expect(await code(executeWrite(state, call, { path: "task://LPT-7/findings" }))).toBe(
      "TASK_MEMORY_TEXT_REQUIRED",
    );
  });

  it("the editor resource saves against the version it resolved", async () => {
    const { kit, state } = await setup();
    await state.writeWhole(call, section("task://LPT-7/state"), "one");
    const resolver = createEditorResolver(state);
    const attempt = await resolver.tryResolve("task://LPT-7/state", call);
    if (attempt.kind !== "resolved" || !attempt.resource.write || !attempt.resource.read)
      throw new Error("not resolved");
    expect(await attempt.resource.read({})).toEqual([{ type: "text", text: "one" }]);
    await kit.foreignWrite("state", "foreign", 1);
    expect(await code(attempt.resource.write([{ type: "text", text: "mine" }], {}))).toBe(
      "TASK_MEMORY_CONFLICT",
    );
    const fresh = await resolver.tryResolve("task://LPT-7/state", call);
    if (fresh.kind !== "resolved" || !fresh.resource.write) throw new Error("not resolved");
    await fresh.resource.write([{ type: "text", text: "foreign\nmine" }], {});
    expect((await kit.stores.state.readSection("LPT-7", "state"))?.version).toBe(3);
    expect(await state.observedVersion(call, "task://LPT-7/state")).toBe(3);
    const overview = await resolver.tryResolve("task://LPT-7", call);
    if (overview.kind !== "resolved" || !overview.resource.write) throw new Error("not resolved");
    expect(await code(overview.resource.write([{ type: "text", text: "x" }], {}))).toBe(
      "TASK_MEMORY_READ_ONLY",
    );
  });
});

describe("task state on the Supabase provider only", () => {
  function setup() {
    const backend = new FakeBackend();
    backend.linear.set("LPT-7", "11111111-1111-4111-8111-111111111111");
    const providers = createSupabaseProviders({ backend });
    const state = new TaskState(
      () => Promise.resolve({ key: "s", state: providers.state, milestones: providers.milestones }),
      () => "host/session",
    );
    return { backend, state };
  }

  it("a first write registers the issue and a read does not", async () => {
    const { backend, state } = setup();
    await state.readSection(call, section("task://LPT-7/state"), { observe: true });
    expect(backend.calls).toEqual(["findIssue LPT-7"]);
    await state.writeWhole(call, section("task://LPT-7/state"), "one");
    expect(backend.calls).toContain("resolveIssue LPT-7");
  });

  it("an unknown cached issue is resolved again once", async () => {
    const { backend, state } = setup();
    const address = section("task://LPT-7/state");
    await state.writeWhole(call, address, "one");
    backend.issues.clear();
    backend.sectionsByIssue.clear();
    state.resetSession();
    expect(await state.writeWhole(call, address, "again")).toEqual({ version: 1, status: "ok" });
    expect(backend.calls.filter((entry) => entry.startsWith("resolveIssue"))).toHaveLength(2);
  });

  it("an unknown Linear issue fails with TASK_ISSUE_NOT_FOUND", async () => {
    const { state } = setup();
    expect(await code(state.writeWhole(call, section("task://LPT-8/state"), "x"))).toBe(
      "TASK_ISSUE_NOT_FOUND",
    );
  });

  it("sync reports the mirror run and its failures", async () => {
    const { backend, state } = setup();
    await state.writeWhole(call, section("task://LPT-7/state"), "one");
    expect(
      (await executeWrite(state, call, { path: "task://LPT-7/sync", content: "" })).summary,
    ).toContain("1 comment(s) created");
    backend.syncErrors = ["Linear said no"];
    const failed = await executeWrite(state, call, { path: "task://LPT-7/sync", content: "" });
    expect(failed.data).toMatchObject({ ok: false });
    expect(failed.summary).toContain("Linear said no");
    backend.syncBusy = true;
    expect(await code(executeWrite(state, call, { path: "task://LPT-7/sync", content: "" }))).toBe(
      "TASK_SYNC_BUSY",
    );
  });

  it("the overview shows mirror status", async () => {
    const { state } = setup();
    await state.writeWhole(call, section("task://LPT-7/state"), "one");
    const overview = await state.overview(call, "LPT-7");
    expect(overview).toContain("Linear: https://linear.app/x/issue/LPT-7");
    expect(overview).toContain("task://LPT-7/state: v1");
    expect(overview).toContain("not mirrored yet");
  });
});

describe("task state on the local provider only", () => {
  it("sync has nothing to mirror, and the overview names no Linear mirror", async () => {
    const { folder, dispose } = await temporaryFolder("task-state-sync");
    try {
      const providers = createLocalProviders({ folder, taskPrefix: "APP" });
      const state = new TaskState(
        () =>
          Promise.resolve({ key: "l", state: providers.state, milestones: providers.milestones }),
        () => "host/session",
      );
      expect(await state.overview(call, "APP-3")).toContain("No task memory yet.");
      await state.writeWhole(call, section("task://APP-3/state"), "one");
      await state.addMilestone(call, "APP-3", "task://APP-3/milestones/new", "Began");
      const sync = await executeWrite(state, call, { path: "task://APP-3/sync", content: "" });
      expect(sync.data).toMatchObject({ ok: true, mirrored: false });
      const overview = await state.overview(call, "APP-3");
      expect(overview).toContain("task://APP-3/state: v1");
      expect(overview).not.toContain("Linear");
      expect(await state.milestones(call, "APP-3")).not.toContain("mirrored");
    } finally {
      await dispose();
    }
  });
});

describe("resources", () => {
  it("whole delete and move are refused, range edits are not", () => {
    expect(isWholeTaskObjectCall({ path: "task://LPT-7/state" })).toBe(true);
    expect(isWholeTaskObjectCall({ path: "notes.md", target: "task://LPT-7/state" })).toBe(true);
    const task = "task://LPT-7/state";
    expect(isWholeTaskObjectCall({ path: task, target: "notes.md" })).toBe(true);
    for (const selector of ["at", "from", "after", "through", "before"])
      expect(isWholeTaskObjectCall({ path: task, [selector]: "a" }), selector).toBe(false);
    for (const selector of [
      "targetAt",
      "targetFrom",
      "targetAfter",
      "targetThrough",
      "targetBefore",
    ]) {
      expect(isWholeTaskObjectCall({ path: "notes.md", target: task, [selector]: "a" })).toBe(
        false,
      );
      expect(isWholeTaskObjectCall({ path: task, target: "notes.md", [selector]: "a" })).toBe(
        false,
      );
    }
    expect(isWholeTaskObjectCall({ path: "notes.md" })).toBe(false);
  });
});

describe("format", () => {
  it("overview lists sections, mirror status and milestones", () => {
    const text = formatOverview(
      "LPT-7",
      {
        url: "https://linear.app/x/issue/LPT-7",
        lastSyncAt: "2026-11-19T12:16:03.966184+00:00",
        lastSyncError: null,
      },
      [
        {
          name: "state",
          version: 3,
          updatedAt: "2026-11-19T12:16:03Z",
          updatedBy: "h/s",
          length: 40,
          mirroredVersion: 2,
        },
      ],
      [{ id: 1, body: "First\nmore", createdAt: "2026-11-19T12:00:00Z", author: "h/s" }],
    );
    expect(text).toContain("Linear mirror: last sync 2026-11-19 12:16 UTC");
    expect(text).toContain(
      "- task://LPT-7/state: v3, 40 chars, updated 2026-11-19 12:16 UTC by h/s, mirrored v2, newer pending",
    );
    expect(text).toContain("- 2026-11-19 12:00 UTC: First");
    expect(text).not.toContain("more");
    expect(formatOverview("LPT-7", undefined, [], [])).toContain("No task memory yet.");
    expect(syncStatus({ version: 2, mirroredVersion: 2 })).toBe("mirrored");
    expect(syncStatus({ version: 2, mirroredVersion: null })).toBe("not mirrored yet");
  });
});
