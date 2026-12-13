import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runDeployClient } from "#github/broker/deploy.ts";
import type { CiGithubClient } from "#github/broker/github.ts";

it("deploys cached parts promptly and newly discovered parts before acknowledging the push", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deploy-cache-"));
  const socketPath = join(dir, "socket");
  const executable = join(dir, "instance");
  const calls = join(dir, "inventory-calls");
  const deployed = join(dir, "deploy-calls");
  const release = join(dir, "release-refresh");
  await writeFile(
    executable,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args.includes('--list')) {\n fs.appendFileSync(${JSON.stringify(calls)}, 'list\\n');\n const count = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').length;\n const output = () => console.log(JSON.stringify([{part:'first',repository:'acme/first',checkout:'/first',branch:'develop'}, ...(count > 1 ? [{part:'second',repository:'acme/first',checkout:'/second',branch:'develop'}] : [])]));\n if (count > 1) { const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); output(); } }, 20); } else output();\n} else { fs.appendFileSync(${JSON.stringify(deployed)}, args[2] + '\\n'); console.log(JSON.stringify([{part:args[2],status:'installed',from:'old',sha:'new'}])); }\n`,
  );
  await chmod(executable, 0o700);
  let connection: Socket | undefined;
  const results: number[] = [];
  const messages: unknown[] = [];
  const server = createServer((socket) => {
    connection = socket;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data;
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const message = JSON.parse(buffer.slice(0, end)) as {
          type: string;
          seq?: number;
          message?: string;
        };
        buffer = buffer.slice(end + 1);
        if (message.type === "deploy-result" && message.seq !== undefined) {
          results.push(message.seq);
          messages.push(message.message);
        }
      }
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  const abort = new AbortController();
  const worker = runDeployClient({
    socketPath,
    executable,
    client: {} as CiGithubClient,
    signal: abort.signal,
  });
  try {
    await vi.waitFor(() => {
      expect(connection).toBeDefined();
      expect(results).toHaveLength(0);
    });
    await vi.waitFor(async () => expect(await readFile(calls, "utf8")).toBe("list\n"));
    const send = (seq: number, repository: string) =>
      connection?.write(
        `${JSON.stringify({ type: "deploy", seq, delivery: "fixture", receivedAt: "2026-01-01", event: "push", repository, defaultBranch: "develop", payload: { ref: "refs/heads/develop", after: "new" } })}\n`,
      );
    send(1, "acme/first");
    send(1, "acme/first");
    await vi.waitFor(async () => expect(await readFile(deployed, "utf8")).toBe("first\n"));
    expect(results).toEqual([]);
    await writeFile(release, "");
    await vi.waitFor(() => expect(results).toEqual([1]), { timeout: 5000 });
    expect(await readFile(calls, "utf8")).toBe("list\nlist\n");
    expect(messages).toEqual([undefined]);
    expect(await readFile(deployed, "utf8")).toBe("first\nsecond\n");
  } finally {
    abort.abort();
    await worker;
    connection?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
