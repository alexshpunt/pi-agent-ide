import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { throughCodemode } from "./codemode-only.ts";

type Loadout = Parameters<NonNullable<ToolDefinition["prepareLoadout"]>>[0];

function loadout(...names: string[]): Loadout {
  return {
    declared: names.map((name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: undefined }),
    })),
    callable: [],
    registered: [],
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  };
}

function fixture(description = () => "Fixture") {
  return defineTool({
    name: "read",
    label: "Read",
    get description() {
      return description();
    },
    parameters: Type.Object({}),
    execute: async () => ({ content: [], details: undefined }),
  });
}

test("an IDE tool is hidden from the model only while Codemode is declared", () => {
  const tool = throughCodemode(fixture());

  expect(tool.prepareLoadout?.(loadout("read", "codemode"))?.hiddenDeclarations).toEqual(["read"]);
  expect(tool.prepareLoadout?.(loadout("read", "web_search"))).toBeUndefined();
});

test("the hidden tool keeps its own loadout changes and live metadata", () => {
  let description = "before";
  const tool = throughCodemode({
    ...fixture(),
    get description() {
      return description;
    },
    prepareLoadout: (_loadout: Loadout) => ({
      descriptions: { other: "changed" },
      hiddenDeclarations: ["other"],
    }),
  });
  description = "after";

  expect(tool.description).toBe("after");
  expect(tool.prepareLoadout(loadout("read", "codemode"))).toEqual({
    descriptions: { other: "changed" },
    hiddenDeclarations: ["other", "read"],
  });
});
