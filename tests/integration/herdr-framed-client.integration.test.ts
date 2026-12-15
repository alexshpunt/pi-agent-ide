import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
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
      })) as { address: string };
      const attach = (await client.call("terminal.attach", {
        terminal: run.address,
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

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "returns output credit only after a slow consumer processes a real Core flood",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-herdr-flood-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "flood-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    let client: HerdrFramedClient | undefined;
    let started = false;
    let releaseConsumer: (() => void) | undefined;
    try {
      await exec("hc", ["server", "start"], { env });
      started = true;
      const child = spawn("hc", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      const outgoing = new PassThrough();
      outgoing.pipe(child.stdin);
      let channel = 0;
      let credited = 0;
      outgoing.on("data", (frame: Buffer) => {
        if (frame.length >= 13 && frame.readUInt32LE(0) === channel && frame[4] === 1)
          credited += frame.readUInt32LE(9);
      });
      client = new HerdrFramedClient(child.stdout, outgoing, child);
      await client.open();
      const run = (await client.call("terminal.run", {
        argv: [
          "/bin/sh",
          "-c",
          "stty -echo; read -r line; printf 'FLOOD_BEGIN:'; head -c 262144 /dev/zero | tr '\\000' x; printf ':FLOOD_END'",
        ],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      const attach = (await client.call("terminal.attach", {
        terminal: run.address,
        cols: 80,
        rows: 24,
      })) as { channel: number };
      channel = attach.channel;
      const chunks: Buffer[] = [];
      let enteredConsumer!: () => void;
      const firstFrame = new Promise<void>((resolve) => {
        enteredConsumer = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseConsumer = resolve;
      });
      let blocked = false;
      let creditBeforeGate = 0;
      const closed = new Promise<unknown>((resolve, reject) => {
        client?.onDisconnect(reject);
        client?.onStream(channel, async (kind, data) => {
          if (kind === 0) {
            if (!blocked && data.length > 0) {
              blocked = true;
              creditBeforeGate = credited;
              enteredConsumer();
              await gate;
            }
            await new Promise((done) => setTimeout(done, 2));
            chunks.push(Buffer.from(data));
          }
          if (kind === 2) resolve(JSON.parse(data.toString("utf8")) as unknown);
        });
      });
      client.send(channel, 0, Buffer.from("go\n"));
      await firstFrame;
      await new Promise((done) => setTimeout(done, 150));
      expect(credited).toBe(creditBeforeGate);
      releaseConsumer?.();
      expect(await closed).toMatchObject({ reason: "exited", exit_code: 0 });
      const output = Buffer.concat(chunks).toString("utf8");
      const match = /FLOOD_BEGIN:([\s\S]*?):FLOOD_END/.exec(output);
      expect(match?.[1]).toBe("x".repeat(262144));
    } finally {
      releaseConsumer?.();
      client?.close();
      if (started) await exec("hc", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
