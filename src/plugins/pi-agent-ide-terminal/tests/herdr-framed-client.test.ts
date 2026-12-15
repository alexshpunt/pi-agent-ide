import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";

function frame(channel: number, kind: number, data: Buffer): Buffer {
  const header = Buffer.alloc(9);
  header.writeUInt32LE(channel, 0);
  header.writeUInt8(kind, 4);
  header.writeUInt32LE(data.length, 5);
  return Buffer.concat([header, data]);
}

function reply(id: number, result: unknown): Buffer {
  return frame(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result })));
}

describe("Herdr framed client", () => {
  it("preserves fragmented responses and stream frames arriving with their attach reply", async () => {
    const fromCore = new PassThrough();
    const toCore = new PassThrough();
    const client = new HerdrFramedClient(fromCore, toCore);
    let input = Buffer.alloc(0);
    toCore.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
    });
    const opening = client.open();
    const hello = JSON.parse(input.toString().trim()) as { id: number };
    const helloReply = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: { features: [] } }) + "\n",
    );
    fromCore.write(helloReply.subarray(0, 7));
    fromCore.write(helloReply.subarray(7));
    await opening;
    input = Buffer.alloc(0);
    const attached = client.call("terminal.attach", { terminal: "t1" });
    const request = JSON.parse(input.subarray(9).toString()) as { id: number };
    const incoming = Buffer.concat([
      reply(request.id, { channel: 4 }),
      frame(4, 3, Buffer.from([80, 0, 24, 0])),
      frame(4, 0, Buffer.from("hello")),
      frame(4, 2, Buffer.from('{"reason":"exited","exit_code":0}')),
    ]);
    fromCore.write(incoming.subarray(0, 11));
    fromCore.write(incoming.subarray(11));
    const result = (await attached) as { channel: number };
    const received: Array<[number, string]> = [];
    client.onStream(result.channel, (kind, data) => {
      received.push([kind, data.toString()]);
    });
    expect(received).toEqual([
      [3, Buffer.from([80, 0, 24, 0]).toString()],
      [0, "hello"],
      [2, '{"reason":"exited","exit_code":0}'],
    ]);
    const credit = input.subarray(-13);
    expect([credit.readUInt32LE(0), credit.readUInt8(4), credit.readUInt32LE(9)]).toEqual([
      4, 1, 5,
    ]);
    client.close();
  });

  it("waits for the consumer before crediting and delivering subsequent frames", async () => {
    const fromCore = new PassThrough();
    const toCore = new PassThrough();
    let input = Buffer.alloc(0);
    toCore.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
    });
    const client = new HerdrFramedClient(fromCore, toCore);
    const opening = client.open();
    const hello = JSON.parse(input.toString().trim()) as { id: number };
    fromCore.write(JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: {} }) + "\n");
    await opening;
    input = Buffer.alloc(0);
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const received: string[] = [];
    client.onStream(5, (kind, data) => {
      received.push(`${kind}:${data.toString()}`);
      if (kind === 0 && data.toString() === "first") return gate;
    });
    fromCore.write(
      Buffer.concat([
        frame(5, 0, Buffer.from("first")),
        frame(5, 0, Buffer.from("second")),
        frame(5, 2, Buffer.alloc(0)),
      ]),
    );
    expect(received).toEqual(["0:first"]);
    expect(input.length).toBe(0);
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(["0:first", "0:second", "2:"]);
    expect(input.readUInt32LE(9)).toBe(5);
    expect(input.readUInt32LE(22)).toBe(6);
    client.close();
  });

  it("retires streams and reports a disconnect to late subscribers", async () => {
    const fromCore = new PassThrough();
    const toCore = new PassThrough();
    let input = Buffer.alloc(0);
    toCore.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
    });
    const client = new HerdrFramedClient(fromCore, toCore);
    const opening = client.open();
    const hello = JSON.parse(input.toString().trim()) as { id: number };
    fromCore.write(JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: {} }) + "\n");
    await opening;
    const remove = client.onStream(5, () => {});
    remove();
    fromCore.write(frame(5, 0, Buffer.from("late")));
    expect(() => client.onStream(5, () => {})).toThrow(Error);
    const disconnected = new Promise<void>((resolve) => client.onDisconnect(() => resolve()));
    fromCore.end();
    await disconnected;
    expect(toCore.destroyed).toBe(true);
    const errors: Error[] = [];
    client.onDisconnect((error) => errors.push(error));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
  });

  it("closes the connection if a handler throws while queued data drains", async () => {
    const fromCore = new PassThrough();
    const toCore = new PassThrough();
    let input = Buffer.alloc(0);
    toCore.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
    });
    const client = new HerdrFramedClient(fromCore, toCore);
    const opening = client.open();
    const hello = JSON.parse(input.toString().trim()) as { id: number };
    fromCore.write(JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: {} }) + "\n");
    await opening;
    fromCore.write(frame(6, 0, Buffer.from("queued")));
    const failure = new Error("handler failed");
    expect(() =>
      client.onStream(6, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(fromCore.destroyed).toBe(true);
    expect(toCore.destroyed).toBe(true);
    const errors: Error[] = [];
    client.onDisconnect((error) => errors.push(error));
    expect(errors).toEqual([failure]);
  });
  it("resolves concurrent requests by id and rejects pending requests on disconnect", async () => {
    const fromCore = new PassThrough();
    const toCore = new PassThrough();
    let input = Buffer.alloc(0);
    toCore.on("data", (data: Buffer) => {
      input = Buffer.concat([input, data]);
    });
    const client = new HerdrFramedClient(fromCore, toCore);
    const opening = client.open();
    const hello = JSON.parse(input.toString().trim()) as { id: number };
    fromCore.write(JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: {} }) + "\n");
    await opening;
    input = Buffer.alloc(0);
    const one = client.call("one", {});
    const two = client.call("two", {});
    const length = input.readUInt32LE(5);
    const first = JSON.parse(input.subarray(9, 9 + length).toString()) as { id: number };
    const second = JSON.parse(input.subarray(18 + length).toString()) as { id: number };
    fromCore.write(Buffer.concat([reply(second.id, 2), reply(first.id, 1)]));
    expect(await Promise.all([one, two])).toEqual([1, 2]);
    const pending = client.call("three", {});
    fromCore.end();
    await expect(pending).rejects.toBeInstanceOf(Error);
    client.close();
  });
});
