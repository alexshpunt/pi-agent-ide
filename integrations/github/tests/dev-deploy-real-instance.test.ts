import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { deployEvent } from "#github/broker/deploy.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { GithubEvent } from "#github/broker/transport.ts";

// Set this to instance.py in an isolated herdr-app-plugins checkout for the cross-project check.
const instance = process.env.DEV_DEPLOY_REAL_INSTANCE;
const event: GithubEvent = {
  seq: 1,
  delivery: "fixture",
  event: "push",
  receivedAt: "2026-01-01",
  repository: "acme/not-in-inventory",
  defaultBranch: "main",
  payload: { after: "fixture-sha" },
};

for (const repair of [false, true]) {
  it.skipIf(!instance)(
    `uses the real inventory command and ${repair ? "recovers on the second read" : "reports a persistent error"}`,
    async () => {
      const home = await mkdtemp(join(tmpdir(), "real-deploy-inventory-"));
      try {
        const settingsDir = join(home, ".pi/agent");
        await mkdir(settingsDir, { recursive: true });
        const settings = join(settingsDir, "settings.json");
        await writeFile(settings, "{invalid-fixture");
        for (const name of ["pi-stereo-view", "pi-agent-paste", "pi-agent-ask"]) {
          const repo = join(home, "dev/pi", name);
          await mkdir(repo, { recursive: true });
          execFileSync("git", ["init", "-q", repo]);
          execFileSync("git", [
            "-C",
            repo,
            "remote",
            "add",
            "origin",
            `https://github.com/acme/${name}.git`,
          ]);
        }
        const wrapper = join(home, "instance");
        const calls = join(home, "calls");
        // The wrapper isolates HOME and repairs the fixture after the first actual command returns.
        await writeFile(
          wrapper,
          `#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process');\nconst fs=require('node:fs');\nconst result=spawnSync(${JSON.stringify(instance)},process.argv.slice(2),{env:{...process.env,HOME:${JSON.stringify(home)}},encoding:'utf8'});\nprocess.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '');\nfs.appendFileSync(${JSON.stringify(calls)},'call\\n');\nif (${repair}) fs.writeFileSync(${JSON.stringify(settings)},'{}');\nprocess.exitCode=result.status ?? 1;\n`,
        );
        await chmod(wrapper, 0o700);
        const alarms: string[] = [];
        const result = await deployEvent(
          event,
          wrapper,
          {} as CiGithubClient,
          new AbortController().signal,
          undefined,
          undefined,
          (alarm) => alarms.push(alarm),
        );
        expect(result).toBeUndefined();
        expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
        if (repair) expect(alarms).toEqual([]);
        else {
          expect(alarms).toHaveLength(1);
          expect(alarms[0]).toContain("exit code: 1");
          expect(alarms[0]).toContain('"status": "failed"');
          expect(alarms[0]).toContain("dev deploy:");
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
}
