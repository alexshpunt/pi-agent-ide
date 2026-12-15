import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";

const exec = promisify(execFile);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "exchanges terminal input, output and exit over a real Core attach stream",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-herdr-client-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "transport-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    let client: HerdrFramedClient | undefined;
    let started = false;
    try {
      await exec("hc", ["server", "start"], { env });
      started = true;
      const child = spawn("hc", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      client = new HerdrFramedClient(child.stdout, child.stdin, child);
      await client.open();
      const run = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "read -r line; printf 'received:%s\\n' \"$line\"; exit 7"],
        no_parent: true,
        no_notify: true,
      })) as { terminal: { address: string } };
      const attach = (await client.call("terminal.attach", {
        terminal: run.terminal.address,
        cols: 80,
        rows: 24,
      })) as { channel: number };
      const chunks: Buffer[] = [];
      const closed = new Promise<unknown>((resolve, reject) => {
        client?.onDisconnect(reject);
        client?.onStream(attach.channel, (kind, data) => {
          if (kind === 0) chunks.push(data);
          if (kind === 2) resolve(JSON.parse(data.toString("utf8")) as unknown);
        });
      });
      client.send(attach.channel, 0, Buffer.from("example-value\n"));
      expect(await closed).toMatchObject({ reason: "exited", exit_code: 7 });
      expect(Buffer.concat(chunks).toString("utf8")).toContain("received:example-value");
    } finally {
      client?.close();
      if (started) await exec("hc", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
