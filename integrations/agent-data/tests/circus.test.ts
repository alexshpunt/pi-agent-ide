import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeBackend } from "#agent-data-tests/fake-backend.ts";
import {
  CircusFailure,
  CircusTasks,
  refusalIn,
  type RunHc,
  withJson,
} from "#agent-data/circus/client.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";
import { resourceFailure, TaskState } from "#agent-data/task-state/service.ts";
import { createStoreResolver } from "#agent-data/task-state/stores.ts";

/** The rules of `circus tasks` for one task, SHO-1. Other tasks are not there. */
class FakeHc {
  answers = true;
  readonly task = {
    number: "SHO-1",
    title: "Count the mugs",
    status: "next",
    labels: ["Bug"],
    description: "",
    state: "The door is open",
    findings: "",
    deviations: "",
    verification: "",
    version: 1,
    created: "2026-01-01T10:00:00.000Z",
    changed: "2026-01-01T10:00:00.000Z",
    log: [] as { time: string; by: string; text: string }[],
  };

  readonly run: RunHc = async ([, verb, number, ...args]) => {
    if (!this.answers) throw new CircusFailure("no answer", false);
    if (verb === "ls") return { tasks: [this.task], kept_here: true };
    if (number !== this.task.number) throw new CircusFailure("There is no such task", true);
    if (verb === "note")
      this.task.log.push({ time: this.task.changed, by: "Ada", text: args[1] ?? "" });
    if (verb === "take") this.task.status = "working";
    if (verb === "edit") {
      const version = args[args.indexOf("--version") + 1];
      const [, name = "", text = ""] = /^--(\w+)=(.*)$/su.exec(args[0] ?? "") ?? [];
      if (version !== String(this.task.version)) throw new CircusFailure("stale", false);
      if (text.includes("[ ]")) {
        const output =
          '{"error":{"kind":"invalid_params","message":"The steps are in `circus todo`"}}';
        throw new CircusFailure(output, false, refusalIn(output));
      }
      Object.assign(this.task, { [name]: text, version: this.task.version + 1 });
    }
    return structuredClone(this.task);
  };
}

test("an option never stands behind the text, and a project has its ID from Linear", async () => {
  expect(withJson(["tasks", "note", "SHO-1", "--", "Chose red"])).toEqual([
    ...["tasks", "note", "--json", "SHO-1", "--", "Chose red"],
  ]);
  const asked: (readonly string[])[] = [];
  const circus = new CircusTasks((args) => {
    asked.push(args);
    return Promise.resolve({ kept_here: true });
  }, "4c1f");
  expect(await circus.isHome()).toBe(true);
  expect(asked).toEqual([["tasks", "ls", "--project=4c1f", "--limit", "1"]]);
});

describe("tasks in Circus", () => {
  let folder: string;
  let hc: FakeHc;
  let state: TaskState;
  let file: string;
  const call = { cwd: "/" };
  const section = (identifier: string, name: string) => ({
    kind: "section" as const,
    identifier,
    section: name,
    source: `task://${identifier}/${name}`,
  });
  const read = (identifier: string, name: string) =>
    state.readSection(call, section(identifier, name), { observe: true });
  const write = (identifier: string, name: string, text: string) =>
    state.writeWhole(call, section(identifier, name), text);

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), "circus-tasks-"));
    file = path.join(folder, "config.json");
    await writeFile(file, '{ "circusTasks": true }');
    hc = new FakeHc();
    const backend = new FakeBackend();
    backend.open = true;
    const supabase = createSupabaseProviders({ backend });
    state = new TaskState(createStoreResolver({ file, supabase, hc: () => hc.run }), () => "me");
  });
  afterEach(() => rm(folder, { recursive: true }));

  test("a save of one text leaves the others fresh, and a text of another agent stays", async () => {
    await read("SHO-1", "state");
    await write("SHO-1", "findings", "The key is lost");
    await write("SHO-1", "state", "The door is closed");
    expect(hc.task).toMatchObject({ state: "The door is closed", findings: "The key is lost" });
    Object.assign(hc.task, { state: "Another agent wrote this", version: 9 });
    await expect(write("SHO-1", "state", "Mine")).rejects.toMatchObject({
      code: "TASK_MEMORY_CONFLICT",
    });
    await expect(write("SHO-1", "plans", "Mine")).rejects.toMatchObject({
      code: "AGENT_DATA_INVALID_ARGUMENT",
    });
  });

  test("the agent reads why Circus refused a text", async () => {
    await read("SHO-1", "state");
    const failure = await write("SHO-1", "state", "[ ] Paint the door").catch((error: unknown) =>
      resourceFailure(error, "task://SHO-1/state"),
    );
    expect(failure).toMatchObject({
      code: "TASK_MEMORY_REQUEST_FAILED",
      effect: "not-applied",
      metadata: { providerReason: "The steps are in `circus todo`" },
    });
    expect((await read("SHO-1", "state")).body).toBe("The door is open");
    expect(
      refusalIn('{"error":{"kind":"internal","message":"/home/ada is full"}}'),
    ).toBeUndefined();
    expect(refusalIn("Segmentation fault")).toBeUndefined();
  });

  test("the card, the milestones and a take work", async () => {
    await state.addMilestone(call, "SHO-1", "task://SHO-1/milestones/new", "Chose red");
    expect(await state.milestones(call, "SHO-1")).toContain("Chose red");
    const status = {
      kind: "field",
      identifier: "SHO-1",
      field: "status",
      source: "task://SHO-1/status",
    } as const;
    await state.cards.writeWhole(call, status, "In Progress");
    expect((await state.boundContext(call, "SHO-1")).card).toMatchObject({
      value: { status: "In Progress" },
    });
  });

  test("other tasks stay in their store, and so do all without the setting", async () => {
    await write("LPT-7", "state", "In Supabase");
    expect((await read("LPT-7", "state")).body).toBe("In Supabase");
    await writeFile(file, "{}");
    expect((await read("SHO-1", "state")).body).toBe("");
  });

  test("without an answer a task is in the old store, but not one that was in Circus", async () => {
    hc.answers = false;
    expect((await read("SHO-1", "state")).body).toBe("");
    hc.answers = true;
    state = new TaskState(createStoreResolver({ file, hc: () => hc.run }), () => "me");
    await read("SHO-1", "state");
    hc.answers = false;
    await expect(write("SHO-1", "state", "Lost?")).rejects.toMatchObject({
      code: "AGENT_DATA_REQUEST_FAILED",
    });
  });
});
