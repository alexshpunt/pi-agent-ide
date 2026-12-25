import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { sshWorkerBundle } from "./ssh-transport.ts";

test.skipIf(process.platform === "win32")(
  "file worker discovers formatter settings relative to the project without temporary storage",
  async () => {
    const project = mkdtempSync(path.join(os.tmpdir(), "formatter-probe-"));
    try {
      mkdirSync(path.join(project, "bin"));
      writeFileSync(path.join(project, "bin", "fixture"), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(project, "bin", "fixture"), 0o755);
      writeFileSync(path.join(project, "package.json"), '{"devDependencies":{"prettier":"1"}}');
      const requests = [
        { operation: "formatter-config-paths", path: project },
        { operation: "formatter-config-paths", path: path.join(project, "missing") },
        {
          operation: "formatter-executables",
          path: project,
          candidates: [
            { command: "fixture", path: "bin" },
            { command: "./bin/fixture" },
            { command: "absent", path: "bin" },
          ],
          prefixes: [],
        },
        {
          operation: "formatter-evidence",
          path: project,
          evidence: {
            files: ["package.json", "missing.json"],
            markers: ["package.json", "missing"],
            listNames: true,
          },
        },
      ];
      const result = spawnSync(
        "python3",
        ["-c", await sshWorkerBundle("linux", "file"), "file-session"],
        {
          cwd: "/",
          env: { ...process.env, PI_CODING_AGENT_DIR: "relative-agent", TMPDIR: "/missing-temp" },
          input: `${requests.map((request) => JSON.stringify(request)).join("\n")}\n`,
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(0);
      const replies = result.stdout
        .trim()
        .split("\n")
        .map((line: string): unknown => JSON.parse(line) as unknown);
      expect(replies[0]).toMatchObject({
        ok: true,
        data: { agent: path.join(project, "relative-agent") },
      });
      expect(replies[1]).toEqual({ ok: false, code: "ENOENT", effect: "not-applied" });
      expect(replies[2]).toEqual({ ok: true, data: [true, true, false] });
      expect(replies[3]).toMatchObject({
        ok: true,
        data: {
          content: { "package.json": '{"devDependencies":{"prettier":"1"}}', "missing.json": null },
          markers: { "package.json": true, missing: false },
          names: expect.arrayContaining(["bin", "package.json"]) as unknown,
        },
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  },
);
