import { tmpdir } from "node:os";

import { expect, it } from "vitest";

import { describeTool } from "#src/codemode/describe-tool.ts";
import { withSearchPrograms } from "#src/terminal/search-programs.ts";

it("leaves the installation of programs to the chat", async () => {
  const before = withSearchPrograms({ PATH: "/machine" }).PATH;
  const text = await describeTool(tmpdir(), "results", (error) => {
    throw error;
  });
  expect(text).toContain("bash");
  // The module of the programs adds its folders at the start of a session.
  expect(withSearchPrograms({ PATH: "/machine" }).PATH).toBe(before);
});
