import { expect, test } from "vitest";
import { createPackagedAgentGuideLoader, writePromptSection } from "./index.ts";

function guides(files: Map<string, string>) {
  return createPackagedAgentGuideLoader(async (id) => {
    const markdown = files.get(id);
    if (markdown === undefined) throw new Error(`ENOENT: ${id}.md`);
    return markdown;
  });
}

test("a section reaches the model when an earlier extension returned a complete prompt", () => {
  const options = { sections: {}, forceSystemPrompt: "The prompt of another extension." };
  writePromptSection(options, "guide", "Call it like this.");
  writePromptSection(options, "unused", "");
  expect(options.forceSystemPrompt).toBe(
    "The prompt of another extension.\n\n<guide>\nCall it like this.\n</guide>",
  );
  expect(options.sections).toMatchObject({ guide: "Call it like this." });
});

test("a reused extension factory keeps guides it read after the package files change", async () => {
  // Pi reuses the loaded factory when it switches sessions; the checkout may have changed since.
  const files = new Map([["kept", "first"]]);
  const load = guides(files);
  const definition = { id: "kept", description: "Kept guide" };
  expect((await load(definition)).markdown).toBe("first");
  files.delete("kept");
  expect((await load(definition)).markdown).toBe("first");
});

test("a failed guide read is retried by the next registration", async () => {
  const files = new Map<string, string>();
  const load = guides(files);
  const definition = { id: "late", description: "Late guide" };
  await expect(load(definition)).rejects.toThrow("ENOENT");
  files.set("late", "now");
  expect((await load(definition)).markdown).toBe("now");
});
