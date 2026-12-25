import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";
import { githubPackageRoot } from "./fixtures/package-root.ts";

test.runIf(process.platform !== "win32")(
  "a failed deploy from a default-branch push reaches a real project Pi and is acknowledged",
  async () => {
    const root = await mkdtemp("/tmp/pi-deploy-e2e-");
    const repo = path.join(root, "repo");
    const socket = path.join(root, "broker.sock");
    const executable = path.join(root, "instance");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/acme/repo.git",
    ]);
    await writeFile(
      path.join(repo, ".linear-project"),
      JSON.stringify({ workspace: "acme", project: "p1", listen: ["ci"] }),
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nconsole.log(JSON.stringify(args.includes('--list') ? [{part:'part1',repository:'acme/repo',checkout:'/fixture',branch:'develop'}] : [{part:'part1',status:'failed',from:'old',sha:'new',step:'step-fixture',output:'output-fixture'}]));\nif (!args.includes('--list')) process.exitCode = 1;\n`,
    );
    await chmod(executable, 0o700);
    const ownerExtension = path.join(repo, "herdr-owner.ts");
    await writeFile(
      ownerExtension,
      `export default (pi) => {
        process.env.PI_HERDR_RPC_OWNER = String(process.ppid);
        let first = true;
        pi.on("agent_end", () => {
          if (!first) return;
          first = false;
          pi.sendUserMessage("Run the busy operation.", { deliverAs: "followUp" });
        });
      };\n`,
    );
    const child = spawn(
      process.execPath,
      [
        path.join(githubPackageRoot, "tests/dev-deploy-broker-process.fixture.ts"),
        root,
        socket,
        executable,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let errors = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      errors += chunk;
    });
    try {
      const lines = createInterface({ input: child.stdout });
      await new Promise<void>((resolve, reject) => {
        lines.on("line", (line) => {
          if (line === "ready") resolve();
        });
        child.once("exit", () => reject(new Error(`broker process exited: ${errors}`)));
      });
      const ide = await currentIde();
      const artifactsDir = testArtifactsDir(import.meta.filename);
      const result = await new PiIntegrationTest({
        testName: "dev-deploy-delivery",
        artifactsDir,
        cwd: repo,
        transport: "rpc",
        isolateUserResources: true,
        environment: { PI_GITHUB_BROKER_SOCKET: socket },
        extensions: [ownerExtension, ide.extension, path.join(githubPackageRoot, "src/index.ts")],
        tools: ["bash"],
        timeoutMs: 30_000,
        conversation: [
          // Finish a real initial turn so the listener is ready before the busy operation.
          assistantMessage([text("Ready.")]),
          assistantMessage(
            [
              toolCall({
                id: "busy",
                name: "bash",
                arguments: {
                  command: `touch ${JSON.stringify(path.join(root, "busy"))}; for i in $(seq 1 200); do [ -f ${JSON.stringify(path.join(root, "sent"))} ] && break; sleep 0.05; done; test -f ${JSON.stringify(path.join(root, "sent"))}; sleep 0.3; test ! -f ${JSON.stringify(path.join(root, "acked"))}`,
                },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Original turn complete.")]),
          assistantMessage(
            [
              toolCall({
                id: "wait-ack",
                name: "bash",
                arguments: {
                  command: `for i in $(seq 1 200); do [ -f ${JSON.stringify(path.join(root, "acked"))} ] && exit 0; sleep 0.05; done; exit 1`,
                },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Deploy follow-up complete.")]),
        ],
      }).run("Run the operation.");
      expect(getToolExecution(result, "busy").isError).toBe(false);
      expect(getToolExecution(result, "wait-ack").isError).toBe(false);
      const run = await readFile(
        path.join(artifactsDir, "dev-deploy-delivery", "run.jsonl"),
        "utf8",
      );
      const records = run
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string; data?: string });
      const session = records.find((record) => record.kind === "session")?.data;
      if (!session) throw new Error("Pi session artifact missing");
      const entries = session
        .split("\n")
        .filter(Boolean)
        .map(
          (line) => JSON.parse(line) as { type: string; customType?: string; content?: unknown },
        );
      const delivered = entries.filter(
        (entry) => entry.type === "custom_message" && entry.customType === "github-ci-broker",
      );
      expect(delivered).toHaveLength(1);
      const observed = JSON.stringify(delivered[0].content);
      for (const value of [
        "part1",
        "new",
        "LPT-42",
        "https://example.test/pr",
        "step-fixture",
        "output-fixture",
      ])
        expect(observed).toContain(value);
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
      await rm(root, { recursive: true, force: true });
    }
  },
  45_000,
);
