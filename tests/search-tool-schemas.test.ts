import { expect, test } from "vitest";
import { Type } from "typebox";
import { resultInputSchema } from "pi-agent-resource";
import { astSearchSchema } from "#src/plugins/pi-agent-ide-ast/src/tool-ast-search.ts";

test("ast_search serializes an optional result-input path without compositor metadata", () => {
  const schema = astSearchSchema;
  expect(Type.IsOptional(schema.properties.path)).toBe(true);
  const { description: _description, ...path } = JSON.parse(
    JSON.stringify(schema.properties.path),
  ) as Record<string, unknown>;
  expect(path).toEqual(JSON.parse(JSON.stringify(resultInputSchema)));
});
