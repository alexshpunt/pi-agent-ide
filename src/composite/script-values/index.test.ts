import { describe, expect, test } from "vitest";

import { nullableValueSchema, scriptValueOf } from "./index.ts";

const input = (shown: string, details: unknown = {}) => ({
  shown,
  outcome: { status: "success", data: {} },
  content: [],
  details,
});

describe("scriptValueOf", () => {
  test("an IDE tool without its own value resolves to its readable string", () => {
    expect(scriptValueOf("fixture").project(input("staged"))).toBe("staged");
    expect(nullableValueSchema(scriptValueOf("fixture"))).toEqual({
      anyOf: [{ type: "string" }, { type: "null" }],
    });
  });

  test("a declared union gains null as one more variant", () => {
    const variants = nullableValueSchema(scriptValueOf("read")).anyOf;
    expect(Array.isArray(variants) && variants.at(-1)).toEqual({ type: "null" });
    expect(Array.isArray(variants) && variants[0]).toMatchObject({ required: ["text", "id"] });
  });
});
