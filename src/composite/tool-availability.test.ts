import {
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { createIdeToolAvailability } from "./tool-availability.ts";

// The fake keeps registration state only; real-Pi tests own native execution and lifecycle.
test("an excluded IDE tool stays hidden when registered again and keeps live metadata", () => {
  const tools = new Map<
    string,
    Pick<
      ToolDefinition,
      | "name"
      | "description"
      | "promptGuidelines"
      | "parameters"
      | "exposure"
      | "namespace"
      | "annotations"
    >
  >();
  let selection = ["-read"];
  let active: string[] = [];
  let description = "Initial read description";
  const registerTool: ExtensionAPI["registerTool"] = (tool) => {
    tools.set(tool.name, defineTool(tool));
  };
  const pi: Pick<
    ExtensionAPI,
    "registerTool" | "getSettings" | "getAllTools" | "getActiveTools" | "setActiveTools"
  > = {
    registerTool,
    getSettings: () => ({ defaultTools: selection }),
    getAllTools: () =>
      [...tools.values()].map((tool) => ({
        ...tool,
        exposure: tool.exposure ?? "direct",
        sourceInfo: {
          path: "test",
          source: "inline",
          scope: "temporary",
          origin: "top-level",
        } as const,
      })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
  };
  const availability = createIdeToolAvailability(pi, () => {});
  const read = defineTool({
    name: "read",
    label: "Read",
    exposure: "direct",
    namespace: { name: "ide_read", description: "Read resources." },
    annotations: { readOnlyHint: false },
    get description() {
      return description;
    },
    get promptGuidelines() {
      return [description];
    },
    parameters: Type.Object({}),
    async execute() {
      return { content: [], details: undefined };
    },
  });
  availability.api.registerTool(read);
  availability.reconcile(true);
  availability.api.registerTool(read);
  description = "Updated read description";
  const hidden = tools.get("read");
  expect(hidden?.exposure).toBe("hidden");
  expect(hidden?.description).toBe(description);
  expect(hidden?.promptGuidelines).toEqual([description]);
  expect(hidden?.namespace).toBe(read.namespace);
  expect(hidden?.annotations).toBe(read.annotations);
  selection = ["+read"];
  availability.reconcile(true);
  expect(tools.get("read")).toMatchObject({ exposure: "direct", namespace: read.namespace });
  expect(active).toContain("read");
});

test("a tool for scripts is not offered for direct calls, even when the host activates its name", () => {
  const tools = new Map<string, ToolDefinition["exposure"]>();
  let active = ["read", "edit"];
  const availability = createIdeToolAvailability(
    {
      registerTool: (tool) => {
        tools.set(tool.name, tool.exposure);
      },
      getSettings: () => ({}),
      getAllTools: () =>
        [...tools].map(([name, exposure]) => ({
          name,
          description: name,
          parameters: Type.Object({}),
          exposure: exposure ?? "direct",
          sourceInfo: { path: "test", source: "inline", scope: "temporary", origin: "top-level" },
        })),
      getActiveTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
    },
    () => {},
  );
  for (const [name, exposure] of [
    ["read", "direct"],
    ["edit", "codemode"],
  ] as const)
    availability.api.registerTool({
      name,
      label: name,
      exposure,
      description: name,
      namespace: { name: "ide_fixture", description: "Fixture." },
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: undefined }),
    });

  availability.reconcile(true);

  expect(active).toEqual(["read"]);
  expect(tools.get("edit")).toBe("codemode");
});

test.each([
  { settings: [], tools: ["codemode", "tool_search"], activated: ["codemode"] },
  { settings: ["-codemode"], tools: ["codemode", "tool_search"], activated: ["tool_search"] },
  { settings: [], tools: ["tool_search"], activated: ["codemode"] },
])("the model reaches IDE tools through $activated", ({ settings, tools, activated }) => {
  const registered = new Map<string, ToolDefinition["exposure"]>(
    tools.map((name) => [name, "model-only"]),
  );
  let active: string[] = [];
  const availability = createIdeToolAvailability(
    {
      registerTool: (tool) => {
        registered.set(tool.name, tool.exposure);
      },
      getSettings: () => ({ defaultTools: settings }),
      getAllTools: () =>
        [...registered].map(([name, exposure]) => ({
          name,
          description: name,
          parameters: Type.Object({}),
          exposure: exposure ?? "direct",
          sourceInfo: { path: "test", source: "inline", scope: "temporary", origin: "top-level" },
        })),
      getActiveTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
    },
    () => {
      registered.set("codemode", "model-only");
    },
  );
  availability.api.registerTool({
    name: "deferred_fixture",
    label: "deferred_fixture",
    exposure: "deferred",
    description: "Fixture",
    namespace: { name: "ide_fixture", description: "Fixture." },
    parameters: Type.Object({}),
    execute: async () => ({ content: [], details: undefined }),
  });

  availability.reconcile(true, [], true);

  expect(active).toEqual(activated);
});

test.each([undefined, { name: "external_fixture", description: "Fixture namespace" }])(
  "capability loader exclusions apply before reconciliation regardless of namespace (%s)",
  (namespace) => {
    const name = "ide_capability_fixture";
    let selection = [`+${name}`, `-${name}`];
    let description = "fixture-initial";
    let parameters = Type.Object({});
    const tools = new Map<
      string,
      Pick<
        ToolDefinition,
        "exposure" | "parameters" | "description" | "promptGuidelines" | "namespace"
      > & { execute: unknown }
    >();
    const registerTool: ExtensionAPI["registerTool"] = (tool) => {
      tools.set(tool.name, defineTool(tool));
    };
    const availability = createIdeToolAvailability(
      {
        registerTool,
        getSettings: () => ({ defaultTools: selection }),
        getAllTools: () => [],
        getActiveTools: () => [],
        setActiveTools: () => {},
      },
      () => {},
    );
    const loader = defineTool({
      name,
      label: name,
      exposure: "deferred",
      namespace,
      get description() {
        return description;
      },
      get promptGuidelines() {
        return [description];
      },
      get parameters() {
        return parameters;
      },
      async execute() {
        return { content: [], details: undefined };
      },
    });
    availability.api.registerTool(loader);
    const hidden = tools.get(name);
    expect(hidden?.exposure).toBe("hidden");
    expect(hidden?.execute).toBe(loader.execute);
    expect(hidden?.namespace).toBe(namespace);
    description = "fixture-updated";
    parameters = Type.Object({});
    expect(hidden?.description).toBe(description);
    expect(hidden?.promptGuidelines).toEqual([description]);
    expect(hidden?.parameters).toBe(parameters);
    selection = [`-${name}`, `+${name}`];
    availability.api.registerTool(loader);
    expect(tools.get(name)).toBe(loader);
    selection = [`-${name}`];
    availability.reconcile();
    expect(tools.get(name)?.exposure).toBe("hidden");
    selection = [`-${name}`, name];
    availability.api.registerTool(loader);
    expect(tools.get(name)).toBe(loader);
    selection = [`-${name}`];
    availability.api.registerTool(loader);
    expect(tools.get(name)?.exposure).toBe("hidden");
    selection = [];
    availability.reconcile();
    expect(tools.get(name)).toBe(loader);
  },
);

test.each(["optional_fixture"])(
  "deferred IDE tool %s stays deferred through exclusion and restoration",
  (name) => {
    let selection: string[] = [];
    let metadata: ToolDefinition["parameters"] = Type.Object({ initial: Type.String() });
    const tools = new Map<string, ToolDefinition>();
    const registerTool: ExtensionAPI["registerTool"] = (definition) => {
      tools.set(definition.name, defineTool(definition));
    };
    const availability = createIdeToolAvailability(
      {
        registerTool,
        getSettings: () => ({ defaultTools: selection }),
        getAllTools: () => [],
        getActiveTools: () => [],
        setActiveTools: () => {},
      },
      () => {},
    );
    const definition = defineTool({
      name,
      label: name,
      exposure: "deferred",
      namespace: { name: "ide_fixture", description: "Fixture namespace" },
      description: "Fixture tool",
      get parameters() {
        return metadata;
      },
      async execute() {
        return { content: [], details: undefined };
      },
    });
    availability.api.registerTool(definition);
    expect(tools.get(name)?.exposure).toBe("deferred");
    metadata = Type.Object({ updated: Type.Number() });
    expect(tools.get(name)?.parameters).toBe(metadata);
    expect(tools.get(name)?.execute).toBe(definition.execute);
    selection = [`-${name}`];
    availability.reconcile();
    expect(tools.get(name)?.exposure).toBe("hidden");
    selection = [];
    availability.reconcile();
    expect(tools.get(name)?.exposure).toBe("deferred");
    expect(tools.get(name)?.parameters).toBe(metadata);
  },
);
