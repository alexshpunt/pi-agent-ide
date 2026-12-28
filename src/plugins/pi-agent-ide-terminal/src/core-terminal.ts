import { Type } from "typebox";
import { Value } from "typebox/value";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";

const DATA = 0;
const CLOSE = 2;
const RESIZE = 3;
const INPUT_REJECTED = 7;
const OUTPUT_LOST = 8;
const INPUT_ELSEWHERE = 9;
const PAINT_END = 10;
const REQUIRED_FEATURES = [
  "run_attach",
  "observer_input",
  "loss_notifications",
  "paint_end",
  "env_replace",
  "resize_notifications",
  "input_notifications",
] as const;
const HELLO_TIMEOUT_MS = 3_000;

const Hello = Type.Object({ framed: Type.Literal(true), features: Type.Array(Type.String()) });
const RunResult = Type.Object({
  address: Type.String({ minLength: 1 }),
  channel: Type.Integer({ minimum: 1 }),
  observer_input: Type.Literal(true),
  env_replace: Type.Optional(Type.Boolean()),
  loss_notifications: Type.Literal(true),
  paint_end: Type.Literal(true),
  resize_notifications: Type.Literal(true),
  input_notifications: Type.Literal(true),
});
const Close = Type.Object({
  reason: Type.String(),
  exit_code: Type.Union([Type.Integer(), Type.Null()]),
  signal: Type.Union([Type.Integer(), Type.Null()]),
});

export interface HerdrShellLabel {
  version: 1;
  session: string;
  agent: string;
  tool: "bash" | "powershell";
  background: boolean;
  /** The number that the agent uses for the terminal. */
  number?: number;
  started: string;
  command: string;
  name: string | null;
  toolCallId?: string;
  parentToolCallId?: string;
}

export interface HerdrCallbacks {
  paint(data: Buffer): void | Promise<void>;
  paintEnd?(): void | Promise<void>;
  data(data: Buffer): void | Promise<void>;
  resize(cols: number, rows: number): void;
  outputLost(): void;
  inputRejected(): void;
  inputElsewhere(): void;
  end(code: number | null, signal: number | null, reason: string): void;
  disconnect(error: Error): void;
}

export interface CoreConnection {
  close(): void;
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  send(channel: number, kind: number, payload?: Buffer): void;
  onStream(
    channel: number,
    handler: (kind: number, payload: Buffer) => void | Promise<void>,
  ): () => void;
  onDisconnect(listener: (error: Error) => void): () => void;
}

export interface CoreProcess {
  readonly address?: string;
  close(): void;
  listen(callbacks: HerdrCallbacks): void;
  write(data: string): void;
  stop(): Promise<void>;
  updateLabel(label: HerdrShellLabel): Promise<void>;
}

export interface CoreRunOptions {
  parent: string;
  on?: string;
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  label: HerdrShellLabel;
}

export interface CoreBackend {
  connect(): Promise<CoreConnection | undefined>;
  run(client: CoreConnection, options: CoreRunOptions): Promise<CoreProcess>;
}

/** A run started, but its negotiated observer is unsafe for this client. */
export class CoreCapabilityMismatch extends Error {}

/** A dedicated connection is retained with its session across extension reloads. */
export class HerdrTerminal {
  readonly #client: CoreConnection;
  readonly address: string;
  readonly #channel: number;
  #closed = false;
  #labels: Promise<void> = Promise.resolve();

  constructor(client: CoreConnection, address: string, channel: number) {
    this.#client = client;
    this.address = address;
    this.#channel = channel;
  }

  /** A failed capability probe is safe to fall back from; no shell has started yet. */
  static async connect(): Promise<HerdrFramedClient | undefined> {
    const client = HerdrFramedClient.connect();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hello = await Promise.race([
        client.open(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Core hello timed out")), HELLO_TIMEOUT_MS);
        }),
      ]);
      if (
        Value.Check(Hello, hello) &&
        REQUIRED_FEATURES.every((feature) => hello.features.includes(feature))
      )
        return client;
    } catch {
      // Probe failures are not spawn failures.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    client.close();
    return undefined;
  }

  /** Never retry with node-pty after run: an uncertain reply may hide a live process. */
  static async run(client: CoreConnection, options: CoreRunOptions): Promise<HerdrTerminal> {
    const result = await client.call("terminal.run", {
      argv: options.argv,
      cwd: options.cwd,
      ...(options.on === undefined ? { env: options.env, env_replace: true } : { on: options.on }),
      ...(options.on === undefined ? { parent: options.parent } : {}),
      caller: options.parent,
      no_notify: true,
      labels: { "pi.shell": JSON.stringify(options.label) },
      size: { cols: options.cols, rows: options.rows },
      attach: {
        observe: true,
        observer_input: true,
        loss_notifications: true,
        paint_end: true,
        resize_notifications: true,
        input_rejections: true,
        input_notifications: true,
        cols: options.cols,
        rows: options.rows,
        caller: options.parent,
      },
    });
    if (
      !Value.Check(RunResult, result) ||
      (options.on === undefined && result.env_replace !== true)
    ) {
      let stopped = false;
      if (
        typeof result === "object" &&
        result !== null &&
        "address" in result &&
        typeof result.address === "string"
      ) {
        try {
          await client.call("terminal.kill", { terminal: result.address, caller: options.parent });
          stopped = true;
        } catch {
          // The run may still be alive. Never retry a command after this point.
        }
      }
      const fields = [
        "observer_input",
        "loss_notifications",
        "paint_end",
        "resize_notifications",
        "input_notifications",
        ...(options.on === undefined ? ["env_replace"] : []),
      ];
      const missing = fields.filter(
        (field) =>
          typeof result !== "object" ||
          result === null ||
          !(field in result) ||
          (result as Record<string, unknown>)[field] !== true,
      );
      throw new CoreCapabilityMismatch(
        `Core did not confirm the requested terminal stream${missing.length ? ` (${missing.join(", ")})` : ""}; ${stopped ? "the terminal was stopped" : "the terminal could not be confirmed stopped"}. The command may have run; it was not retried.`,
      );
    }
    return new HerdrTerminal(client, result.address, result.channel);
  }

  listen(callbacks: HerdrCallbacks): void {
    let painting = true;
    this.#client.onDisconnect((error) => {
      if (!this.#closed) {
        this.#closed = true;
        callbacks.disconnect(error);
      }
    });
    this.#client.onStream(this.#channel, (kind, payload) => {
      if (kind === DATA) {
        return painting ? callbacks.paint(payload) : callbacks.data(payload);
      } else if (kind === PAINT_END) {
        if (!painting || payload.length !== 0) throw new Error("Invalid Core paint boundary");
        painting = false;
        return callbacks.paintEnd?.();
      } else if (kind === RESIZE) {
        if (payload.length !== 4) throw new Error("Invalid Core resize");
        const cols = payload.readUInt16LE(0);
        const rows = payload.readUInt16LE(2);
        if (!cols || !rows) throw new Error("Invalid Core terminal size");
        callbacks.resize(cols, rows);
        painting = true;
      } else if (kind === OUTPUT_LOST) {
        if (payload.length !== 0) throw new Error("Invalid Core loss notification");
        callbacks.outputLost();
        painting = true;
      } else if (kind === INPUT_ELSEWHERE) {
        if (payload.length !== 0) throw new Error("Invalid Core input notification");
        callbacks.inputElsewhere();
      } else if (kind === INPUT_REJECTED) {
        callbacks.inputRejected();
      } else if (kind === CLOSE) {
        const value: unknown = JSON.parse(payload.toString("utf8"));
        if (!Value.Check(Close, value)) throw new Error("Invalid Core close notification");
        this.#closed = true;
        callbacks.end(value.exit_code, value.signal, value.reason);
        this.#client.close();
      }
    });
  }

  write(data: string): void {
    if (this.#closed) throw new Error("Core terminal is closed");
    const bytes = Buffer.from(data);
    const frameSize = 16 * 1024;
    for (let offset = 0; offset < bytes.length; offset += frameSize)
      this.#client.send(this.#channel, DATA, bytes.subarray(offset, offset + frameSize));
  }

  close(): void {
    this.#closed = true;
    this.#client.close();
  }

  async stop(): Promise<void> {
    if (!this.#closed) await this.#client.call("terminal.kill", { terminal: this.address });
  }

  updateLabel(label: HerdrShellLabel): Promise<void> {
    const operation = this.#labels
      .catch(() => {})
      .then(async () => {
        if (!this.#closed)
          await this.#client.call("terminal.label", {
            terminal: this.address,
            labels: { "pi.shell": JSON.stringify(label) },
            return_record: false,
          });
      });
    this.#labels = operation;
    return operation;
  }
}
