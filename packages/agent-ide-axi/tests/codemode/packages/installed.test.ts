import path from "node:path";
import { expect, test } from "vitest";

import { folderOf } from "#src/codemode/packages/installed.ts";

test.each([
  ["npm:plain", "/pi/npm/node_modules/plain"],
  ["npm:plain@1.2.3", "/pi/npm/node_modules/plain"],
  ["npm:@scope/name", "/pi/npm/node_modules/@scope/name"],
  ["npm:@scope/name@^2", "/pi/npm/node_modules/@scope/name"],
  ["git:example.com/user/repo", "/pi/git/example.com/user/repo"],
  ["git:https://example.com/user/repo.git@v1", "/pi/git/example.com/user/repo"],
  ["https://example.com/user/repo", "/pi/git/example.com/user/repo"],
  ["git:git@example.com:user/repo@v1", "/pi/git/example.com/user/repo"],
  ["ssh://git@example.com:2222/user/repo.git", "/pi/git/example.com/user/repo"],
  ["~/work/repo", "/home/work/repo"],
  ["/work/repo", "/work/repo"],
  ["packages/repo", "/pi/packages/repo"],
])("the package %s is in %s", (source, folder) => {
  expect(folderOf(source, "/pi", "/home")).toBe(path.normalize(folder));
});
