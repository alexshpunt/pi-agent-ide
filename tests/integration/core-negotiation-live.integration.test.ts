import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  HerdrTerminal,
  type CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

const exec = promisify(execFile);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "negotiates the real Core features and sends input to an observer with a replaced environment",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-negotiation-"));
    const changes: Record<string, string> = {
      HC_SESSION: "negotiation-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      PI_CORE_INHERITED_TEST: "must-not-leak",
    };
    const previous = new Map(Object.keys(changes).map((key) => [key, process.env[key]]));
    Object.assign(process.env, changes);
    let started = false;
    let client: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    let viewer: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    try {
      await exec("hc", ["server", "start"], { env: process.env });
      started = true;
      client = await HerdrTerminal.connect();
      expect(client).toBeDefined();
      if (!client) throw new Error("Core feature negotiation failed");
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 60"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      const connected = client;
      let address = "";
      let resized = false;
      let resolvePaint!: () => void;
      const paintFinished = new Promise<void>((resolve) => {
        resolvePaint = resolve;
      });
      const observingClient: CoreConnection = {
        close: () => connected.close(),
        call: async (method, params) => {
          const result = await connected.call(method, params);
          if (method === "terminal.run") address = (result as { address: string }).address;
          return result;
        },
        send: (channel, kind, payload) => connected.send(channel, kind, payload),
        onStream: (channel, handler) =>
          connected.onStream(channel, (kind, payload) => {
            const result = handler(kind, payload);
            if (resized && kind === 10) resolvePaint();
            return result;
          }),
        onDisconnect: (listener) => connected.onDisconnect(listener),
      };
      const terminal = await HerdrTerminal.run(observingClient, {
        parent: parent.address,
        argv: [
          "/bin/sh",
          "-c",
          'read -r value; read -r other; printf \'INPUT:%s OTHER:%s ENV:%s\' "$value" "$other" "${PI_CORE_INHERITED_TEST-unset}"',
        ],
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        cols: 80,
        rows: 24,
        label: {
          version: 1,
          session: "session",
          agent: "agent",
          tool: "bash",
          background: false,
          started: "now",
          command: "read",
          name: null,
        },
      });
      const chunks: Buffer[] = [];
      const paintsAfterResize: Buffer[] = [];
      let resolveResize!: () => void;
      const resizeReceived = new Promise<void>((resolve) => {
        resolveResize = resolve;
      });
      let resolveObserverEcho!: () => void;
      const observerEcho = new Promise<void>((resolve) => {
        resolveObserverEcho = resolve;
      });
      let resolveExternalInput!: () => void;
      const externalInput = new Promise<void>((resolve) => {
        resolveExternalInput = resolve;
      });
      const closed = new Promise<number | null>((resolve, reject) => {
        terminal.listen({
          paint: (data) => {
            if (resized) paintsAfterResize.push(Buffer.from(data));
          },
          data: (data) => {
            chunks.push(Buffer.from(data));
            if (Buffer.concat(chunks).includes(Buffer.from("observer-value")))
              resolveObserverEcho();
          },
          resize: (cols, rows) => {
            if (cols === 100 && rows === 30) {
              resized = true;
              resolveResize();
            }
          },
          outputLost: () => {},
          inputRejected: () => reject(new Error("Input rejected")),
          inputElsewhere: resolveExternalInput,
          end: (code) => resolve(code),
          disconnect: reject,
        });
      });
      viewer = await HerdrTerminal.connect();
      if (!viewer) throw new Error("Second viewer could not connect");
      const attached = (await viewer.call("terminal.attach", {
        terminal: address,
        cols: 80,
        rows: 24,
        caller: parent.address,
      })) as { channel: number };
      viewer.onStream(attached.channel, () => {});
      const size = Buffer.alloc(4);
      size.writeUInt16LE(100, 0);
      size.writeUInt16LE(30, 2);
      viewer.send(attached.channel, 3, size);
      await resizeReceived;
      await paintFinished;
      terminal.write("observer-value\n");
      await observerEcho;
      viewer.send(attached.channel, 0, Buffer.from("viewer-value\n"));
      await externalInput;
      expect(await closed).toBe(0);
      expect(paintsAfterResize.length).toBeGreaterThan(0);
      expect(Buffer.concat(chunks).toString()).toContain(
        "INPUT:observer-value OTHER:viewer-value ENV:unset",
      );
    } finally {
      viewer?.close();
      client?.close();
      if (started) await exec("hc", ["server", "stop"], { env: process.env });
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
