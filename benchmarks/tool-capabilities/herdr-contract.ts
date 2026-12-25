import { schemaShape } from "./validation.ts";
import type { Inventory } from "./inventory.ts";

const park = {
  type: "object",
  additionalProperties: false,
  properties: { terminal: { type: "string", minLength: 1 } },
  required: ["terminal"],
};
const restore = {
  type: "object",
  additionalProperties: false,
  properties: {
    bookmark: { type: "string", minLength: 1 },
    message: { type: "string", minLength: 1 },
  },
  required: ["bookmark"],
};
const replicate = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
    task: { type: "string", minLength: 1 },
    workingDocument: { type: "string", minLength: 1 },
  },
  required: ["name", "task"],
};
const headlessSubagent = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
    task: { type: "string", minLength: 1 },
    profile: { type: "string", minLength: 1 },
    requestId: { type: "string", minLength: 1 },
    machine: { type: "string" },
    model: { type: "string", minLength: 1 },
    thinking: {
      anyOf: ["off", "minimal", "low", "medium", "high", "xhigh"].map((value) => ({
        type: "string",
        const: value,
      })),
    },
    fallbackModel: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
    folder: { type: "string", minLength: 1 },
    workingDocument: { type: "string", minLength: 1 },
  },
  required: ["name", "task", "profile"],
};
/** A visible session can also let its helper ask the user. */
const subagent = {
  ...headlessSubagent,
  properties: { ...headlessSubagent.properties, askUser: { type: "boolean" } },
};
const tame = {
  type: "object",
  additionalProperties: false,
  properties: {
    terminal: { type: "string", minLength: 1 },
    action: {
      anyOf: [
        { type: "string", const: "claim" },
        { type: "string", const: "release" },
        { type: "string", const: "status" },
      ],
    },
  },
  required: ["terminal"],
};
const waitForAgents = {
  type: "object",
  additionalProperties: false,
  properties: {
    path: {
      anyOf: [
        { type: "string", minLength: 1 },
        { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 20 },
      ],
    },
    background: { type: "boolean" },
  },
  required: ["path"],
};

function checkMode(tools: Inventory["tools"], headless: boolean): void {
  const contracts: Record<string, unknown> = {
    park,
    restore,
    replicate,
    subagent: headless ? headlessSubagent : subagent,
    tame,
    wait_for_agents: waitForAgents,
  };
  const mode = headless ? "headless" : "visible";
  if (tools.length !== Object.keys(contracts).length)
    throw Error(`Herdr inventory is incomplete in a ${mode} session`);
  for (const tool of tools) {
    if (JSON.stringify(tool.parameters) !== JSON.stringify(schemaShape(contracts[tool.name])))
      throw Error(`Herdr schema changed in a ${mode} session: ${tool.name}`);
    if (tool.name !== "wait_for_agents" && tool.exposure !== "direct")
      throw Error(`Herdr direct tool exposure changed in a ${mode} session: ${tool.name}`);
    if (
      tool.name === "wait_for_agents" &&
      (tool.namespace !== "Herdr" || tool.exposure !== "deferred")
    )
      throw Error(`Herdr wait discovery changed in a ${mode} session`);
  }
}

/**
 * Compare the Herdr tools of both a visible and a headless session with their recorded contracts,
 * and return the number of tools.
 */
export async function checkHerdrContracts(
  inventory: (headless: boolean) => Promise<Inventory>,
): Promise<number> {
  let count = 0;
  for (const headless of [false, true]) {
    const { tools } = await inventory(headless);
    checkMode(tools, headless);
    count = tools.length;
  }
  return count;
}
