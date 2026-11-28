import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MilestoneProvider, StateProvider } from "#agent-data/providers.ts";
import { expectCode } from "#agent-data-tests/support.ts";
import type { Opened } from "./tasks.ts";

/** The contract every state provider keeps; `task` is a task identifier the provider accepts. */
export function describeStateProviderContract(
  label: string,
  open: () => Promise<Opened<StateProvider>>,
  task = "AGENT-1",
): void {
  describe(`${label}: state provider contract`, () => {
    let opened: Opened<StateProvider>;
    let state: StateProvider;
    beforeEach(async () => {
      opened = await open();
      state = opened.provider;
    });
    afterEach(() => opened.dispose());
    const save = (name: string, body: string, expectedVersion: number, id = task) =>
      state.writeSection(id, name, body, { expectedVersion, author: "agent" });

    it("reads a missing section as absent and an empty task as having none", async () => {
      expect(await state.readSection(task, "state")).toBeUndefined();
      expect(await state.listSections(task)).toEqual([]);
      expect(await state.history(task, "state")).toEqual([]);
    });

    it("creates a section at version 0 and returns the exact text it was given", async () => {
      const body = "- [x] one\n\n---\n  trailing spaces  \nüñí\n";
      expect(await save("state", body, 0)).toMatchObject({ status: "ok", version: 1 });
      const section = await state.readSection(task, "state");
      expect(section).toMatchObject({
        name: "state",
        body,
        version: 1,
        updatedBy: "agent",
        length: body.length,
      });
      expect(Date.parse(section?.updatedAt ?? "")).not.toBeNaN();
      expect((await state.readSection(task.toLowerCase(), "state"))?.body).toBe(body);
    });

    it("saves only on the version the caller based the text on", async () => {
      await save("state", "one", 0);
      await expectCode(save("state", "again", 0), "AGENT_DATA_CONFLICT");
      expect(await save("state", "two", 1)).toMatchObject({ status: "ok", version: 2 });
      await expectCode(save("state", "stale", 1), "AGENT_DATA_CONFLICT");
      await expectCode(save("state", "ahead", 5), "AGENT_DATA_CONFLICT");
      expect((await state.readSection(task, "state"))?.body).toBe("two");
    });

    it("keeps the version when the body does not change", async () => {
      await save("state", "same", 0);
      expect(await save("state", "same", 1)).toMatchObject({ status: "unchanged", version: 1 });
      expect(await state.history(task, "state")).toHaveLength(1);
    });

    it("keeps every version readable and lists them newest first", async () => {
      await save("findings", "v1", 0);
      await save("findings", "v2", 1);
      await save("findings", "v3", 2);
      expect((await state.history(task, "findings")).map((revision) => revision.version)).toEqual([
        3, 2, 1,
      ]);
      expect(
        (await state.history(task, "findings", { limit: 2 })).map((revision) => revision.version),
      ).toEqual([3, 2]);
      expect((await state.readVersion(task, "findings", 1)).body).toBe("v1");
      expect((await state.readVersion(task, "findings", 2)).body).toBe("v2");
      expect((await state.readVersion(task, "findings", 3)).body).toBe("v3");
      await expectCode(state.readVersion(task, "findings", 4), "AGENT_DATA_VERSION_NOT_FOUND");
      await expectCode(state.readVersion(task, "findings", 0), "AGENT_DATA_VERSION_NOT_FOUND");
      await expectCode(state.readVersion(task, "missing", 1), "AGENT_DATA_VERSION_NOT_FOUND");
    });

    it("lists sections by name and keeps tasks apart", async () => {
      await save("verification", "v", 0);
      await save("state", "s", 0);
      await save("state", "other task", 0, "AGENT-2");
      expect((await state.listSections(task)).map((section) => section.name)).toEqual([
        "state",
        "verification",
      ]);
      expect((await state.readSection("AGENT-2", "state"))?.body).toBe("other task");
    });

    it("rejects section names that other task:// resources use", async () => {
      for (const name of ["Bad", "milestones", "sync", "history", "1abc", "with space", ""]) {
        await expectCode(save(name, "x", 0), "AGENT_DATA_INVALID_ARGUMENT");
      }
      await expectCode(state.readSection("nonsense", "state"), "AGENT_DATA_INVALID_ARGUMENT");
    });
  });
}

/** The contract every milestone provider keeps. */
export function describeMilestoneProviderContract(
  label: string,
  open: () => Promise<Opened<MilestoneProvider>>,
  task = "AGENT-1",
): void {
  describe(`${label}: milestone provider contract`, () => {
    let opened: Opened<MilestoneProvider>;
    let milestones: MilestoneProvider;
    beforeEach(async () => {
      opened = await open();
      milestones = opened.provider;
    });
    afterEach(() => opened.dispose());

    it("appends milestones that read back oldest first with growing numbers", async () => {
      expect(await milestones.list(task)).toEqual([]);
      const first = (
        await milestones.append(task, { body: "Started\n\nwith detail", author: "agent" })
      ).milestone;
      const second = (
        await milestones.append(task.toLowerCase(), { body: "Done", author: "other" })
      ).milestone;
      expect(first).toMatchObject({ body: "Started\n\nwith detail", author: "agent" });
      expect(second).toMatchObject({ author: "other" });
      expect(second.id).toBeGreaterThan(first.id);
      expect(Date.parse(first.createdAt)).not.toBeNaN();
      expect(await milestones.list(task)).toEqual([first, second]);
    });

    it("returns the latest milestones when limited", async () => {
      for (const body of ["a", "b", "c", "d"])
        await milestones.append(task, { body, author: "agent" });
      expect(
        (await milestones.list(task, { limit: 2 })).map((milestone) => milestone.body),
      ).toEqual(["c", "d"]);
    });

    it("keeps tasks apart and rejects empty milestones", async () => {
      await milestones.append(task, { body: "mine", author: "agent" });
      expect(await milestones.list("AGENT-2")).toEqual([]);
      await expectCode(
        milestones.append(task, { body: "   ", author: "agent" }),
        "AGENT_DATA_INVALID_ARGUMENT",
      );
      await expectCode(milestones.list("nonsense"), "AGENT_DATA_INVALID_ARGUMENT");
    });
  });
}
