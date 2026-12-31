import { scriptDeclarations } from "pi-agent-text-editor/api/codemode-script";
import { expect, test } from "vitest";

const shared = "type Options = {};";

test("the model learns each script function that is there, and a shared type once", () => {
  const text = scriptDeclarations([
    { name: "bash", description: `${shared}\n\ndeclare function bash(): Options;` },
    { name: "fish", description: `${shared}\n\ndeclare function fish(): Options;` },
    { name: "off", description: "declare function off(): void;", exposure: "hidden" },
    { name: "search", description: "Use search to find text." },
  ]);
  expect(text.split("\n\n")).toEqual([
    shared,
    "declare function bash(): Options;",
    "declare function fish(): Options;",
  ]);
});
