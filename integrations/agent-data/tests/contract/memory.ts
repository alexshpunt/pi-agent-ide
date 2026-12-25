import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemoryProvider } from "#agent-data/providers.ts";
import { expectCode } from "#agent-data-tests/support.ts";
import type { Opened } from "./tasks.ts";

const record = (summary = "Where the blue kite is stored."): string =>
  `---\nkind: fact\nsummary: ${summary}\n---\n\n"It is in the cupboard."\n`;
const catalog = (summary = "Toys and where they are."): string =>
  `---\nkind: catalog\nsummary: ${summary}\n---\n`;

/** The contract every memory provider keeps. */
export function describeMemoryProviderContract(
  label: string,
  open: () => Promise<Opened<MemoryProvider>>,
): void {
  describe(`${label}: memory provider contract`, () => {
    let opened: Opened<MemoryProvider>;
    let memory: MemoryProvider;
    beforeEach(async () => {
      opened = await open();
      memory = opened.provider;
    });
    afterEach(() => opened.dispose());

    const seed = async (): Promise<void> => {
      await memory.write({ catalog: "toys", name: "_catalog" }, catalog(), {
        expectedVersion: null,
      });
      await memory.write({ catalog: "toys", name: "kite" }, record(), { expectedVersion: null });
    };

    it("starts empty", async () => {
      expect(await memory.listCatalogs()).toEqual([]);
      expect(await memory.listRecords()).toEqual([]);
      await expectCode(memory.read({ name: "anything" }), "AGENT_DATA_RECORD_NOT_FOUND");
    });

    it("keeps catalogs, their records and root records apart", async () => {
      await seed();
      await memory.write({ name: "profile" }, record("Root."), { expectedVersion: null });
      expect(await memory.listCatalogs()).toEqual(["toys"]);
      expect(await memory.listRecords("toys")).toEqual([{ catalog: "toys", name: "kite" }]);
      expect(await memory.listRecords()).toEqual([{ name: "profile" }]);
      const read = await memory.read({ catalog: "toys", name: "kite" });
      expect(read.text).toBe(record());
      expect(read.version).toMatch(/^[0-9a-f]{12}$/u);
      expect((await memory.read({ catalog: "toys", name: "_catalog" })).text).toBe(catalog());
    });

    it("creates once and updates only the version the caller read", async () => {
      await seed();
      const ref = { catalog: "toys", name: "kite" };
      await expectCode(
        memory.write(ref, record("Again."), { expectedVersion: null }),
        "AGENT_DATA_CONFLICT",
      );
      const { version } = await memory.read(ref);
      await expectCode(
        memory.write(ref, record("Stale."), { expectedVersion: "000000000000" }),
        "AGENT_DATA_CONFLICT",
      );
      expect(await memory.write(ref, record(), { expectedVersion: version })).toMatchObject({
        status: "unchanged",
        version,
      });
      const updated = await memory.write(ref, record("Red kite."), { expectedVersion: version });
      expect(updated.status).toBe("updated");
      expect((await memory.read(ref)).version).toBe(updated.version);
      await expectCode(
        memory.write({ catalog: "toys", name: "ball" }, record(), { expectedVersion: version }),
        "AGENT_DATA_RECORD_NOT_FOUND",
      );
    });

    it("needs a catalog before its records and keeps names unique", async () => {
      await expectCode(
        memory.write({ catalog: "garden", name: "rose" }, record(), { expectedVersion: null }),
        "AGENT_DATA_PARENT_MISSING",
      );
      await memory.write({ name: "garden" }, record(), { expectedVersion: null });
      await expectCode(
        memory.write({ catalog: "garden", name: "_catalog" }, catalog(), { expectedVersion: null }),
        "AGENT_DATA_ALREADY_EXISTS",
      );
      await seed();
      await expectCode(
        memory.write({ name: "toys" }, record(), { expectedVersion: null }),
        "AGENT_DATA_ALREADY_EXISTS",
      );
    });

    it("rejects malformed names", async () => {
      for (const ref of [
        { name: "Bad" },
        { name: "a/b" },
        { name: "_catalog" },
        { catalog: "Toys", name: "x" },
        { catalog: "toys", name: "Bad_Name" },
      ]) {
        await expectCode(
          memory.write(ref, record(), { expectedVersion: null }),
          "AGENT_DATA_INVALID_ARGUMENT",
        );
      }
    });

    it("renames and moves records without replacing others", async () => {
      await seed();
      await memory.write({ catalog: "toys", name: "ball" }, record("Ball."), {
        expectedVersion: null,
      });
      await memory.move({ catalog: "toys", name: "kite" }, { catalog: "toys", name: "red-kite" });
      expect((await memory.read({ catalog: "toys", name: "red-kite" })).text).toBe(record());
      await expectCode(
        memory.read({ catalog: "toys", name: "kite" }),
        "AGENT_DATA_RECORD_NOT_FOUND",
      );
      await expectCode(
        memory.move({ catalog: "toys", name: "red-kite" }, { catalog: "toys", name: "ball" }),
        "AGENT_DATA_ALREADY_EXISTS",
      );
      await expectCode(
        memory.move({ catalog: "toys", name: "red-kite" }, { catalog: "nowhere", name: "kite" }),
        "AGENT_DATA_PARENT_MISSING",
      );
      await expectCode(
        memory.move({ catalog: "toys", name: "gone" }, { name: "x" }),
        "AGENT_DATA_RECORD_NOT_FOUND",
      );
      await expectCode(
        memory.move({ catalog: "toys", name: "_catalog" }, { name: "x" }),
        "AGENT_DATA_INVALID_ARGUMENT",
      );
    });

    it("deletes records, and a catalog only when it is empty", async () => {
      await seed();
      const description = { catalog: "toys", name: "_catalog" };
      await expectCode(memory.remove(description), "AGENT_DATA_NOT_EMPTY");
      const { version } = await memory.read({ catalog: "toys", name: "kite" });
      await expectCode(
        memory.remove({ catalog: "toys", name: "kite" }, { expectedVersion: "000000000000" }),
        "AGENT_DATA_CONFLICT",
      );
      await memory.remove({ catalog: "toys", name: "kite" }, { expectedVersion: version });
      await expectCode(
        memory.remove({ catalog: "toys", name: "kite" }),
        "AGENT_DATA_RECORD_NOT_FOUND",
      );
      await memory.remove(description);
      expect(await memory.listCatalogs()).toEqual([]);
    });
  });
}
