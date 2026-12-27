import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { declareScriptFunction } from "../../src/api/codemode-script.ts";

/** The prompt sections of a session with these active tools. */
function promptSections(active: string[], exposure: ToolDefinition["exposure"]) {
  const sections: Record<string, string> = {};
  const pi = {
    getAllTools: () => [{ name: "edit", description: "edit(path, change)", exposure }],
    getActiveTools: () => active,
    on: (_event: string, handler: (event: BeforeAgentStartEvent) => void) =>
      handler({ systemPromptOptions: { sections } } as BeforeAgentStartEvent),
  };
  declareScriptFunction(pi as unknown as ExtensionAPI, "edit");
  return Object.values(sections).join("");
}

test("the prompt shows how to call a script function only where scripts can call it", () => {
  expect(promptSections(["codemode"], "codemode")).toContain("edit(path, change)");
  expect(promptSections(["read"], "codemode")).toBe("");
  expect(promptSections(["codemode"], "hidden")).toBe("");
});
