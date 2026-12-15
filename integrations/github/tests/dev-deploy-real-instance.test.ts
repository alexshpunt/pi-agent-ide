import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { deployEvent, runDeployClient } from "#github/broker/deploy.ts";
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

it.skipIf(!instance)(
  "records a real deploy failure received over the broker socket",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "real-deploy-client-"));
    const socketPath = join(home, "broker.sock");
    const server = createServer();
    const abort = new AbortController();
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    let worker: Promise<void> | undefined;
    let socket: Socket | undefined;
    try {
      await mkdir(join(home, ".pi/agent"), { recursive: true });
      const repo = join(home, "dev/pi/ordinary");
      for (const name of ["ordinary", "pi-stereo-view", "pi-agent-paste", "pi-agent-ask"]) {
        const checkout = join(home, "dev/pi", name);
        await mkdir(checkout, { recursive: true });
        execFileSync("git", ["init", "-q", "-b", "main", checkout]);
        execFileSync("git", ["-C", checkout, "config", "protocol.https.allow", "never"]);
        execFileSync("git", [
          "-C",
          checkout,
          "remote",
          "add",
          "origin",
          `https://github.com/acme/${name}.git`,
        ]);
      }
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "fixture",
      ]);
      const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      await writeFile(join(home, ".pi/agent/settings.json"), JSON.stringify({ packages: [repo] }));
      // Never contact the real GitHub remote from this fixture.
      await writeFile(join(home, ".gitconfig"), "[http]\n\tproxy = http://127.0.0.1:1\n");
      const wrapper = join(home, "instance");
      const trace = join(home, "commands.jsonl");
      await writeFile(
        wrapper,
        `#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process');\nconst fs=require('node:fs'); const trace=${JSON.stringify(trace)}; const args=process.argv.slice(2);\nfs.appendFileSync(trace, JSON.stringify({stage:'start',args})+'\\n');\nconst result=spawnSync(${JSON.stringify(instance)},args,{env:{...process.env,HOME:${JSON.stringify(home)}},encoding:'utf8'});\nfs.appendFileSync(trace, JSON.stringify({stage:'end',args,status:result.status,stdout:result.stdout,stderr:result.stderr})+'\\n');\nprocess.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exitCode=result.status ?? 1;\n`,
      );
      await chmod(wrapper, 0o700);
      server.listen(socketPath);
      await once(server, "listening");
      const connection = once(server, "connection");
      worker = runDeployClient({
        socketPath,
        executable: wrapper,
        client: {} as CiGithubClient,
        signal: abort.signal,
      });
      const [accepted] = (await connection) as [Socket];
      socket = accepted;
      const lines = createInterface({ input: accepted });
      const nextLine = async (stage: string) => {
        try {
          const [line] = (await Promise.race([
            once(lines, "line", { signal: AbortSignal.timeout(8_000) }),
            once(accepted, "close").then(() => {
              throw new Error("socket closed");
            }),
          ])) as [string];
          return line;
        } catch (error) {
          const commands = await readFile(trace, "utf8").catch(() => "no commands started");
          throw new Error(`Waiting for ${stage}: ${String(error)}\n${commands}`, { cause: error });
        }
      };
      await nextLine("subscription");
      const received = nextLine("deploy result");
      socket.write(
        `${JSON.stringify({ ...event, type: "deploy", repository: "acme/ordinary", payload: { after: sha } })}\n`,
      );
      const line = await received;
      const reply = JSON.parse(line) as { seq: number; message?: string; alarm?: string };
      expect(reply.seq).toBe(event.seq);
      expect(reply.alarm).toBeUndefined();
      expect(reply.message).toContain("ordinary");
      const record = logs.mock.calls
        .map(([value]) => String(value))
        .find((value) => value.includes('"part":"ordinary"'));
      if (!record) throw new Error("Deploy result log missing");
      const result = JSON.parse(record.slice(record.indexOf("{"))) as {
        repository: string;
        branch: string;
        part: string;
        status: string;
        reason?: string;
      };
      expect(result).toMatchObject({
        repository: "acme/ordinary",
        branch: "main",
        part: "ordinary",
        status: "failed",
      });
      expect(result.reason).toBeTruthy();
    } finally {
      socket?.destroy();
      abort.abort();
      await worker;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      logs.mockRestore();
      await rm(home, { recursive: true, force: true });
    }
  },
  15_000,
);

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
