import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { HerdrTerminal } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";

const exec = promisify(execFile);
const DATA = 0;
const CLOSE = 2;
const PAINT_END = 10;

type Frame = { kind: number; data: Buffer };

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "keeps an immediate atomic run's initial paint, live output and close in order",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-herdr-atomic-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "atomic-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    let client: HerdrFramedClient | undefined;
    let started = false;
    try {
      await exec("circus", ["server", "start"], { env });
      started = true;
      const child = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      client = new HerdrFramedClient(child.stdout, child.stdin, child);
      const hello = (await client.open()) as { features: string[] };
      expect(hello.features).toEqual(expect.arrayContaining(["run_attach", "paint_end"]));
      for (let i = 0; i < 10; i++) {
        const marker = `atomic-marker-${i}`;
        const run = (await client.call("terminal.run", {
          argv: ["/bin/sh", "-c", `printf '${marker}\\n'; exit 7`],
          no_parent: true,
          no_notify: true,
          attach: { cols: 80, rows: 24, paint_end: true },
        })) as { channel: number; paint_end: boolean };
        expect(run.paint_end).toBe(true);
        const frames: Frame[] = [];
        const streamClient = client;
        const closed = new Promise<unknown>((resolve, reject) => {
          const off = streamClient.onDisconnect(reject);
          streamClient.onStream(run.channel, (kind, data) => {
            frames.push({ kind, data: Buffer.from(data) });
            if (kind === CLOSE) {
              off();
              resolve(JSON.parse(data.toString("utf8")) as unknown);
            }
          });
        });
        expect(await closed).toMatchObject({ reason: "exited", exit_code: 7 });
        const end = frames.findIndex((frame) => frame.kind === PAINT_END);
        expect(end).toBeGreaterThan(0);
        expect(frames[0]?.kind).toBe(DATA);
        expect(frames[end]?.data.length).toBe(0);
        const text = (part: Frame[]) =>
          Buffer.concat(
            part.filter((frame) => frame.kind === DATA).map((frame) => frame.data),
          ).toString("utf8");
        expect(text(frames.slice(0, end))).not.toContain(marker);
        expect(text(frames.slice(end + 1))).toContain(marker);
        expect(frames.at(-1)?.kind).toBe(CLOSE);
      }
    } finally {
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "delivers loss, replacement paint and subsequent live output through HerdrTerminal",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-herdr-loss-"));
    const proceed = path.join(root, "proceed");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "loss-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    let client: HerdrFramedClient | undefined;
    let release: (() => void) | undefined;
    let started = false;
    try {
      await exec("circus", ["server", "start"], { env });
      started = true;
      const child = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      client = new HerdrFramedClient(child.stdout, child.stdin, child);
      const hello = (await client.open()) as { features: string[] };
      expect(hello.features).toEqual(
        expect.arrayContaining(["run_attach", "paint_end", "loss_notifications"]),
      );
      const command = `head -c 12582912 /dev/zero | tr '\\000' x; printf '\\nBURST_PROCESSED\\n'; while [ ! -e '${proceed}' ]; do sleep 0.02; done; printf LIVE_AFTER_LOSS; exit 7`;
      const run = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", command],
        no_parent: true,
        no_notify: true,
        attach: { cols: 80, rows: 24, paint_end: true, loss_notifications: true },
      })) as { address: string; channel: number; paint_end: boolean; loss_notifications: boolean };
      expect(run).toMatchObject({ paint_end: true, loss_notifications: true });
      const terminal = new HerdrTerminal(client, run.address, run.channel);
      const events: Array<{ kind: "paint" | "data" | "loss"; data?: Buffer }> = [];
      let firstPaint!: () => void;
      const firstPaintSeen = new Promise<void>((resolve) => {
        firstPaint = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let replacement!: () => void;
      const replacementSeen = new Promise<void>((resolve) => {
        replacement = resolve;
      });
      let lossSeen = false;
      let blocked = false;
      const closed = new Promise<{ code: number | null; reason: string }>((resolve, reject) => {
        terminal.listen({
          paint: async (data) => {
            events.push({ kind: "paint", data: Buffer.from(data) });
            if (!blocked) {
              blocked = true;
              firstPaint();
              await gate;
            } else if (lossSeen) replacement();
          },
          data: (data) => {
            events.push({ kind: "data", data: Buffer.from(data) });
          },
          outputLost: () => {
            lossSeen = true;
            events.push({ kind: "loss" });
          },
          resize: () => {},
          inputRejected: () => {},
          inputElsewhere: () => {},
          end: (code, _signal, reason) => resolve({ code, reason }),
          disconnect: reject,
        });
      });
      await firstPaintSeen;
      const deadline = Date.now() + 30_000;
      let burstProcessed = false;
      while (!burstProcessed && Date.now() < deadline) {
        const screen = await client.call("terminal.read", { terminal: run.address });
        burstProcessed = JSON.stringify(screen).includes("BURST_PROCESSED");
        if (!burstProcessed) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(burstProcessed).toBe(true);
      release?.();
      await replacementSeen;
      await writeFile(proceed, "go");
      expect(await closed).toEqual({ code: 7, reason: "exited" });
      const loss = events.findIndex((event) => event.kind === "loss");
      const paint = events.findIndex((event, index) => index > loss && event.kind === "paint");
      const live = events.findIndex((event, index) => index > paint && event.kind === "data");
      expect(loss).toBeGreaterThanOrEqual(0);
      expect(paint).toBeGreaterThan(loss);
      expect(live).toBeGreaterThan(paint);
      const liveText = Buffer.concat(
        events
          .slice(paint + 1)
          .filter((event) => event.kind === "data")
          .map((event) => event.data ?? Buffer.alloc(0)),
      ).toString("utf8");
      expect(liveText).toContain("LIVE_AFTER_LOSS");
    } finally {
      release?.();
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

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
      await exec("circus", ["server", "start"], { env });
      started = true;
      const child = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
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
        paint_end: true,
      })) as { channel: number; paint_end: boolean };
      expect(attach.paint_end).toBe(true);
      const kinds: number[] = [];
      const chunks: Buffer[] = [];
      const closed = new Promise<unknown>((resolve, reject) => {
        client?.onDisconnect(reject);
        client?.onStream(attach.channel, (kind, data) => {
          kinds.push(kind);
          if (kind === 0) chunks.push(data);
          if (kind === 2) resolve(JSON.parse(data.toString("utf8")) as unknown);
        });
      });
      client.send(attach.channel, 0, Buffer.from("example-value\n"));
      expect(await closed).toMatchObject({ reason: "exited", exit_code: 7 });
      expect(kinds[0]).toBe(DATA);
      expect(kinds.indexOf(PAINT_END)).toBeGreaterThan(0);
      expect(kinds.at(-1)).toBe(CLOSE);
      expect(Buffer.concat(chunks).toString("utf8")).toContain("received:example-value");
    } finally {
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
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
      await exec("circus", ["server", "start"], { env });
      started = true;
      const child = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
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
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
