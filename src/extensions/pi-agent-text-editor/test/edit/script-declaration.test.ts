import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { declareScriptFunction } from "pi-agent-text-editor/api/codemode-script";
import { expect, test } from "vitest";

/** The prompt sections of a session with these active tools. */
function promptSections(active: string[], exposure: ToolDefinition["exposure"]) {
  const sections: Record<string, string> = {};
  declareScriptFunction(
    {
      getAllTools: () => [{ name: "edit", description: "edit(path, change)", exposure }],
      getActiveTools: () => active,
      on: (_event, handler) => {
        handler({ systemPromptOptions: { sections } });
      },
    },
    "edit",
  );
  return Object.values(sections).join("");
}

test("the prompt shows how to call a script function only where scripts can call it", () => {
  expect(promptSections(["codemode"], "codemode")).toContain("edit(path, change)");
  expect(promptSections(["read"], "codemode")).toBe("");
  expect(promptSections(["codemode"], "hidden")).toBe("");
});
