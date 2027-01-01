import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { helpersOf } from "#src/processes/helpers.ts";

let folder: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("lists only the agents that this terminal started", async () => {
  folder = await mkdtemp(path.join(tmpdir(), "helpers-"));
  const terminals = [
    { address: "t2", state: "working", agent: "pi", parent: "t1", name: "Review" },
    { address: "t3", state: "asleep", agent: "pi", parent: "t1" },
    { address: "t4", state: "idle", parent: "t1", name: "a program" },
    { address: "t5", state: "idle", agent: "pi", parent: "t9", name: "Other" },
    { address: "t1", state: "working", agent: "pi" },
  ];
  await writeFile(
    path.join(folder, "circus"),
    `#!/bin/sh\necho '${JSON.stringify({ terminals })}'\n`,
    {
      mode: 0o755,
    },
  );
  vi.stubEnv("PATH", folder);
  const helpers = await helpersOf("t1");
  expect(helpers).toHaveLength(2);
  expect(helpers[0]).toMatch(/t2.*Review.*working/u);
  expect(helpers[1]).toMatch(/t3.*asleep/u);
});
