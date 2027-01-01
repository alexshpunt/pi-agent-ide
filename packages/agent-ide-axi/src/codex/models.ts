import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** The catalog has all models with their instructions. */
const MAX_CATALOG_BYTES = 64 * 1024 * 1024;

const Model = Type.Object({
  model_messages: Type.Optional(
    Type.Union([
      Type.Null(),
      Type.Object({ tools: Type.Optional(Type.Union([Type.Null(), Type.Object({})])) }),
    ]),
  ),
});
const Catalog = Type.Object({ models: Type.Array(Model, { minItems: 1 }) });

/** Asks Codex for its models, because another version can have other fields. */
export async function readModels([program, ...args]: readonly [
  string,
  ...string[],
]): Promise<unknown> {
  const { stdout } = await promisify(execFile)(program, [...args, "debug", "models"], {
    maxBuffer: MAX_CATALOG_BYTES,
  });
  return JSON.parse(stdout);
}

/**
 * The same models with our text for the tool `exec`, and without the tools for commands and for
 * changes of files. No setting switches off the second, and the setting for the first does not count
 * for the agents that Codex starts.
 */
export function withScriptTool(catalog: unknown, description: string): object {
  const { models, ...rest } = Value.Parse(Catalog, catalog);
  return {
    ...rest,
    models: models.map((model) => ({
      ...model,
      apply_patch_tool_type: null,
      shell_type: "disabled",
      model_messages: {
        ...model.model_messages,
        tools: { ...model.model_messages?.tools, code_mode: { exec: { description } } },
      },
    })),
  };
}
