import { strict as assert } from "node:assert";
import test from "node:test";
import { findRepositoryRoot } from "#scripts/repository-root.ts";
import { checkHerdrContracts } from "./herdr-contract.ts";
import { herdrInventory, type Inventory } from "./inventory.ts";

const repository = findRepositoryRoot(import.meta.url);

async function subagentFields(headless: boolean): Promise<string[]> {
  const inventory = await herdrInventory(repository, "pi", headless);
  const schema = inventory.tools.find((tool) => tool.name === "subagent")?.parameters;
  return Object.keys((schema as { properties: Record<string, unknown> }).properties);
}

async function inSession(ambient: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env.HERDR_HEADLESS;
  if (ambient === undefined) delete process.env.HERDR_HEADLESS;
  else process.env.HERDR_HEADLESS = ambient;
  try {
    await run();
    assert.equal(process.env.HERDR_HEADLESS, ambient);
  } finally {
    if (previous === undefined) delete process.env.HERDR_HEADLESS;
    else process.env.HERDR_HEADLESS = previous;
  }
}

for (const ambient of ["1", undefined])
  void test(`both session modes match their contracts with HERDR_HEADLESS=${ambient}`, async () => {
    await inSession(ambient, async () => {
      const modes: boolean[] = [];
      await checkHerdrContracts((headless) => {
        modes.push(headless);
        return herdrInventory(repository, "pi", headless);
      });
      assert.deepEqual(modes.toSorted(), [false, true]);
      assert.ok((await subagentFields(false)).includes("askUser"));
      assert.ok(!(await subagentFields(true)).includes("askUser"));
    });
  });

/** The live inventories with one `subagent` field of one mode replaced. */
function changedField(mode: boolean, field: string, schema: unknown) {
  return async (headless: boolean): Promise<Inventory> => {
    const inventory = await herdrInventory(repository, "pi", headless);
    if (headless === mode) {
      const tool = inventory.tools.find((entry) => entry.name === "subagent");
      assert.ok(tool);
      (tool.parameters as { properties: Record<string, unknown> }).properties[field] = schema;
    }
    return inventory;
  };
}

for (const headless of [false, true])
  void test(`a changed subagent field fails the check for headless=${headless}`, async () => {
    await assert.rejects(
      checkHerdrContracts(changedField(headless, "requestId", { type: "number" })),
      /subagent/,
    );
  });

void test("askUser in the headless subagent schema fails the check", async () => {
  await assert.rejects(
    checkHerdrContracts(changedField(true, "askUser", { type: "boolean" })),
    /subagent/,
  );
});
