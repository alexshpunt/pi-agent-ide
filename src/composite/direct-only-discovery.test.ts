import { expect, test } from "vitest";
import { explainDirectOnlyDiscovery } from "./direct-only-discovery.ts";

const search = { name: "tool_search", description: "Find tools." };
const other = { name: "codemode", description: "Run a script." };

test.each([
  ["flat", (tools: unknown[]) => ({ tools })],
  ["function", (tools: unknown[]) => ({ tools: tools.map((tool) => ({ function: tool })) })],
  ["Google", (tools: unknown[]) => ({ config: { tools: [{ functionDeclarations: tools }] } })],
  [
    "Bedrock",
    (tools: unknown[]) => ({ toolConfig: { tools: tools.map((tool) => ({ toolSpec: tool })) } }),
  ],
])("only the declaration of tool_search gets the note in a %s payload", (_format, payload) => {
  const explained = explainDirectOnlyDiscovery(payload([search, other]));
  const { description } = search;
  expect(JSON.stringify(explained)).not.toBe(JSON.stringify(payload([search, other])));
  expect(explained).toEqual(
    payload([
      { ...search, description: expect.stringMatching(`.+${description}$`) as string },
      other,
    ]),
  );
});

test("a payload without tool_search stays the same object", () => {
  const payload = { tools: [other], input: [{ type: "message", tools: [search] }] };
  expect(explainDirectOnlyDiscovery(payload)).toBe(payload);
});
