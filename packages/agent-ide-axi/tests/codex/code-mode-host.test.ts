import { Client, credentials, type ClientReadableStream } from "@grpc/grpc-js";
import { afterEach, expect, test } from "vitest";

import {
  type CodeModeHost,
  type CodexScript,
  type RunCodexScript,
  startCodeModeHost,
} from "#src/codex/code-mode-host.ts";
import { codeModeService, type Method } from "#src/codex/code-mode-protocol.ts";

type Fields = Readonly<Record<string, unknown>>;

const SECOND_MS = 1000;
let codex: FakeCodex | undefined;

afterEach(() => codex?.close());

/** Talks to the host as Codex does. */
class FakeCodex {
  readonly events: Record<string, unknown>[] = [];
  session = "";
  readonly #service = codeModeService();

  private constructor(
    private readonly host: CodeModeHost,
    private readonly client: Client,
  ) {}

  /** `tool` runs the tools of Codex. */
  static async start(
    run: RunCodexScript,
    tool?: (call: Record<string, unknown>) => object,
  ): Promise<FakeCodex> {
    const host = await startCodeModeHost(run);
    const address = new URL(host.url).host;
    codex = new FakeCodex(host, new Client(address, credentials.createInsecure()));
    await codex.#open(tool);
    return codex;
  }

  close(): void {
    this.client.close();
    this.host.close();
  }

  stream(method: Method, request: Fields): ClientReadableStream<Record<string, unknown>> {
    const { path, requestSerialize, responseDeserialize } = this.#method(method);
    const stream = this.client.makeServerStreamRequest<Fields, Record<string, unknown>>(
      path,
      requestSerialize,
      responseDeserialize as (bytes: Buffer) => Record<string, unknown>,
      { session_id: this.session, ...request },
    );
    stream.on("error", () => void 0);
    return stream;
  }

  call(method: Method, request: Fields): Promise<Record<string, unknown>> {
    const { path, requestSerialize, responseDeserialize } = this.#method(method);
    return new Promise((resolve, reject) => {
      this.client.makeUnaryRequest<Fields, Record<string, unknown>>(
        path,
        requestSerialize,
        responseDeserialize as (bytes: Buffer) => Record<string, unknown>,
        { session_id: this.session, ...request },
        (error, answer) => (error ? reject(error) : resolve(answer ?? {})),
      );
    });
  }

  /** Gives the ID of the script and the end of its first observation. */
  async execute(request: Fields = {}): Promise<{ id: string; outcome: Promise<unknown> }> {
    const stream = this.stream("Execute", {
      execution_id: "run",
      tool_call_id: "call_1",
      source: "return 1",
      ...request,
    });
    const events = stream[Symbol.asyncIterator]() as AsyncIterator<Record<string, unknown>>;
    const next = async () => ((await events.next()) as { value: Fields }).value;
    const { cell_id: id } = (await next()).started as { cell_id: string };
    return { id, outcome: next().then(({ outcome }) => outcome) };
  }

  #method(name: Method) {
    const method = this.#service[name];
    if (method === undefined) throw new Error(`No method ${name}`);
    return method;
  }

  async #open(tool?: (call: Record<string, unknown>) => object): Promise<void> {
    const events = this.stream("OpenSession", {});
    this.session = await new Promise((resolve) => {
      events.on("data", (event: { opened?: { session_id: string } }) => {
        if (event.opened) resolve(event.opened.session_id);
        else this.events.push(event);
      });
    });
    const calls = this.stream("SubscribeToToolCalls", {});
    calls.on("data", (call: Record<string, unknown>) => {
      const answer = tool?.(call);
      if (answer)
        void this.call("CompleteToolCall", { ...answer, invocation_id: call.invocation_id });
    });
    await new Promise((resolve) => calls.once("metadata", resolve));
  }
}

function result(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

test("a script gets the request of the model, and Codex gets its result and its end", async () => {
  const scripts: CodexScript[] = [];
  const fake = await FakeCodex.start((script) => {
    scripts.push(script);
    return Promise.resolve({
      content: [
        { type: "text", text: "done" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
      isError: false,
    });
  });
  const { id, outcome } = await fake.execute({ max_output_tokens: 50 });
  expect(await outcome).toMatchObject({
    cell_id: id,
    content_items: [
      { text: { text: "done" } },
      { image: { image_url: "data:image/png;base64,AAAA" } },
    ],
    completed: {},
  });
  expect(scripts).toMatchObject([{ callId: "call_1", code: "return 1", maxOutputTokens: 50 }]);
  await expect.poll(() => fake.events).toMatchObject([{ cell_closed: { cell_id: id } }]);
});

test("a script calls the tools of Codex and gets their values and errors", async () => {
  const fake = await FakeCodex.start(
    async ({ callerTools }, signal) => {
      // Scripts have `bash`, so they do not get the shell of Codex.
      expect(callerTools.tools).toMatchObject([
        { name: "web__run", description: "Searches.", inputSchema: { type: "object" } },
        { name: "broken" },
      ]);
      const found = await callerTools.call("web__run", { query: "tea" }, signal);
      const failure = await callerTools
        .call("broken", {}, signal)
        .catch((error: Error) => error.message);
      return result(JSON.stringify([found, failure]));
    },
    ({ tool_name: name, input_json: input }) =>
      (name as { name: string }).name === "run"
        ? { succeeded: { output_json: Buffer.from(`{"asked":${String(input)}}`) } }
        : { failed: { message: "no" } },
  );
  const { outcome } = await fake.execute({
    enabled_tools: [
      {
        name: "web__run",
        tool_name: { namespace: "web", name: "run" },
        description: "Searches.",
        input_schema_json: Buffer.from('{"type":"object"}'),
      },
      { name: "broken", tool_name: { name: "broken" } },
      { name: "exec_command", tool_name: { name: "exec_command" } },
    ],
  });
  expect(await outcome).toMatchObject({
    content_items: [{ text: { text: '[{"asked":{"query":"tea"}},"no"]' } }],
  });
  await expect
    .poll(() => fake.events)
    .toMatchObject([{ cell_closed: { final_tool_call_sequence: 2 } }]);
});

test("the reason of a failure is apart from the output", async () => {
  const fake = await FakeCodex.start(() =>
    Promise.resolve({
      content: [...result("half").content, ...result("Script error:\nbad").content],
      isError: true,
    }),
  );
  const { outcome } = await fake.execute();
  expect(await outcome).toMatchObject({
    content_items: [{ text: { text: "half" } }],
    completed: { error_text: "bad" },
  });
});

test("the model can go on while a script runs, and get its result later", async () => {
  let finish = () => {};
  const fake = await FakeCodex.start(
    () => new Promise((resolve) => (finish = () => resolve(result("late")))),
  );
  const { id, outcome } = await fake.execute();
  await fake.call("YieldObservation", { execution_id: "run" });
  expect(await outcome).toMatchObject({ yielded: {} });

  const wait = { cell_id: id, wait_id: "wait", yield_time_ms: 20 };
  expect(await fake.call("Wait", wait)).toMatchObject({ live_cell: { yielded: {} } });
  const end = fake.call("Wait", { ...wait, yield_time_ms: 60 * SECOND_MS });
  finish();
  expect(await end).toMatchObject({ live_cell: { content_items: [{ text: { text: "late" } }] } });
  expect(await fake.call("Wait", wait)).toHaveProperty("missing_cell.completed.error_text");
});

test.each(["Terminate", "CloseSession"] as const)("%s cancels a script", async (method) => {
  let isCancelled = false;
  const fake = await FakeCodex.start(
    (_script, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          isCancelled = true;
          reject(new Error("cancelled"));
        });
      }),
  );
  const { id } = await fake.execute();
  const answer = await fake.call(method, { cell_id: id });
  if (method === "Terminate") expect(answer).toMatchObject({ live_cell: { terminated: {} } });
  await expect.poll(() => isCancelled).toBe(true);
});

test("a request for a session that is over fails, so that Codex opens a new one", async () => {
  const fake = await FakeCodex.start(() => Promise.resolve(result("")));
  fake.session = "old";
  await expect(fake.call("Wait", { cell_id: "1", wait_id: "2" })).rejects.toMatchObject({
    code: 5,
  });
  await expect(fake.execute()).rejects.toMatchObject({ code: 5 });
});
