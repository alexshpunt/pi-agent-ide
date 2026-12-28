import { describe, expect, test } from "vitest";

import type { AgentDocumentation } from "#src/api/documentation.ts";
import { AgentDocumentationRegistry } from "#src/documentation/registry.ts";

const document = (id: string, overrides: Partial<AgentDocumentation> = {}): AgentDocumentation => ({
  id,
  description: `${id} description`,
  markdown: `# ${id}`,
  ...overrides,
});

describe("AgentDocumentationRegistry", () => {
  test("validates IDs, content, and duplicates atomically", () => {
    const registry = new AgentDocumentationRegistry();
    registry.register([document("valid")]);

    expect(() => registry.register([document("Bad ID")])).toThrow("Invalid documentation ID");
    expect(() => registry.register([document("empty", { markdown: "" })])).toThrow("Markdown");
    expect(() => registry.register([document("valid")])).toThrow("already registered");
    expect(() => registry.register([document("batch"), document("batch")])).toThrow(
      "already registered",
    );
    expect(registry.list().map(({ id }) => id)).toEqual(["valid"]);
  });

  test("lists in the order of the IDs", () => {
    const registry = new AgentDocumentationRegistry();
    registry.register(["vision", "general", "editing"].map((id) => document(id)));
    expect(registry.list().map(({ id }) => id)).toEqual(["editing", "general", "vision"]);
  });
});

test("keeps static guide snapshots while preserving deliberate lazy catalog bodies", () => {
  const registry = new AgentDocumentationRegistry();
  let content = "# First";
  const staticGuide = document("static");
  const lazyGuide: AgentDocumentation = {
    ...document("lazy"),
    get markdown() {
      return content;
    },
  };
  registry.register([staticGuide, lazyGuide]);
  Object.assign(staticGuide, { markdown: "# Changed" });
  content = "# Second";
  expect(registry.get("static")?.markdown).toBe("# static");
  expect(registry.get("lazy")?.markdown).toBe("# Second");
});
