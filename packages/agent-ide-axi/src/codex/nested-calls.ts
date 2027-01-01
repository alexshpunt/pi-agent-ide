import { Type } from "typebox";
import { Value } from "typebox/value";

const NestedId = Type.String({ pattern: "^exec-" });
const NestedCall = Type.Object({
  id: NestedId,
  type: Type.Union([
    Type.Literal("mcpToolCall"),
    Type.Literal("dynamicToolCall"),
    Type.Literal("webSearch"),
  ]),
});
/** A page of a history has more about each item. */
const NestedEntry = Type.Union([NestedCall, Type.Object({ item: NestedCall })]);
/** News about a call that a script makes. */
const NestedNews = Type.Object({
  method: Type.TemplateLiteral("item/${string}"),
  params: Type.Union([Type.Object({ itemId: NestedId }), Type.Object({ item: NestedCall })]),
});

/**
 * Takes the calls of scripts out of a message of Codex, and gives nothing if nothing remains. The
 * client shows these calls inside of the script, so it must not get them twice.
 */
export function withoutNestedCalls(line: string): string | undefined {
  // The history of a chat can come in one long line, and most lines are of no interest.
  if (!line.includes('"exec-')) return line;
  const message: unknown = JSON.parse(line);
  if (Value.Check(NestedNews, message)) return undefined;
  // The answers with a history have it at different places.
  return JSON.stringify(message, (_name, value: unknown) =>
    Array.isArray(value) ? value.filter((item) => !Value.Check(NestedEntry, item)) : value,
  );
}
