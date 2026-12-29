import assert from "node:assert/strict";
import { test } from "node:test";

import { solvedIn } from "./run.ts";
import { tasks } from "./tasks.ts";

for (const [name, { files, solved }] of Object.entries(tasks))
  void test(`${name} is not solved before the model works`, () => {
    assert.equal(
      solvedIn(solved, (file) => {
        const content = files[file];
        if (content === undefined) throw new Error(`${file} does not exist`);
        return Buffer.from(content);
      }),
      false,
    );
  });
