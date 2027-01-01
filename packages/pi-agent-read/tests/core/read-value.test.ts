import { expect, test } from "vitest";
import type { ResourceResolver } from "pi-agent-resource";
import { createSandboxRead, type ReadImage } from "#src/api/script-read.ts";
import { MAX_VALUE_BYTES, readValue } from "#src/core/value/read-value.ts";

type Stored = string | Uint8Array | readonly string[];

/** `read` as a script has it, over sources in memory. */
function readerOf(files: Readonly<Record<string, Stored>>, signal?: AbortSignal) {
  const shown: ReadImage[] = [];
  let bytesRead = 0;
  const resolver: ResourceResolver = {
    id: "memory",
    async tryResolve(source) {
      const stored = files[source];
      if (stored === undefined)
        return {
          kind: "failed",
          error: Object.assign(new Error("ENOENT: internal detail"), { code: "ENOENT" }),
        };
      if (typeof stored !== "string" && !(stored instanceof Uint8Array))
        return {
          kind: "resolved",
          resource: { source, entries: stored, read: async () => [{ type: "text", text: "" }] },
        };
      const bytes = Buffer.from(stored);
      return {
        kind: "resolved",
        resource: {
          source,
          readBytes: async (offset: number, limit = bytes.length) => {
            bytesRead += limit;
            const part = bytes.subarray(offset, offset + limit);
            return { bytes: part, byteOffset: offset, totalBytes: bytes.length };
          },
          read: async () => [
            { type: "text", text: "An image\n[Image: twice as large.]" },
            { type: "image", data: "aW1n", mimeType: "image/png" },
          ],
        },
      };
    },
  };
  const read = createSandboxRead(
    async (request) =>
      (
        await readValue(
          request,
          { cwd: "/", ...(signal && { signal }) },
          {
            resolvers: [{ resolver }],
            guards: [],
          },
        )
      ).reply,
    (image) => shown.push(image),
    () => ["watch"],
    (base64) => Uint8Array.from(Buffer.from(base64, "base64")),
  );
  return { read, shown, bytesRead: () => bytesRead };
}

const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index}\r\n`).join("");
/** More than what goes through the sandbox. */
const LARGE = numbered(50_000);

test("a text comes complete, with ordinary line breaks", async () => {
  const { read } = readerOf({
    "a.txt": "\uFEFFone\r\ntwo\r\n",
    "large.txt": LARGE,
    "empty.txt": "",
  });

  expect(await read("a.txt")).toBe("one\ntwo\n");
  expect(await read("large.txt")).toBe(LARGE.replaceAll("\r\n", "\n"));
  expect(await read("empty.txt")).toBe("");
  // The index of `map` and the encoding of `readFile` change nothing.
  const untyped = read as (source: string, other: unknown) => Promise<unknown>;
  for (const other of [0, "utf8"]) expect(await untyped("a.txt", other)).toBe("one\ntwo\n");
});

test("a folder is an array of names", async () => {
  const { read } = readerOf({ folder: ["a.ts", "b.md"] });

  expect(await read("folder")).toEqual(["a.ts", "b.md"]);
  expect(await read("folder", { filter: (name) => name.endsWith(".md") })).toEqual(["b.md"]);
});

test.each([
  ["small", numbered(20)],
  ["large", LARGE],
])("filter and map go through the lines of a %s text", async (_size, content) => {
  const { read } = readerOf({ log: content });

  expect(await read("log", { filter: (line) => /^line 1[23]$/u.test(line) })).toEqual([
    "line 12",
    "line 13",
  ]);
  expect(
    await read("log", {
      filter(line, index) {
        return index === 7 && line.length > 0;
      },
      map: (line, index) => ({ line, index }),
    }),
  ).toEqual([{ line: "line 7", index: 7 }]);
  expect(await read("log", { map: (line) => line })).toHaveLength(content.split("\r\n").length - 1);
});

test("a function may use variables of the script and return promises", async () => {
  const { read } = readerOf({ log: LARGE });
  const wanted = "line 42000";

  expect(await read("log", { filter: (line) => line === wanted })).toEqual([wanted]);
  expect(await read("log", { filter: async (line) => line === wanted })).toEqual([wanted]);
});

test("a file that is too large is refused before it is read, and filter still works", async () => {
  const line = `${"x".repeat(1023)}\n`;
  const huge = `${line.repeat(MAX_VALUE_BYTES / 1000)}last\n`;
  const { read, bytesRead } = readerOf({ huge });
  const wanted = "last";

  await expect(read("huge")).rejects.toThrow("huge");
  expect(bytesRead()).toBeLessThan(MAX_VALUE_BYTES / 10);
  expect(await read("huge", { filter: (text) => text.length < 10 })).toEqual(["last"]);
  // The error names the variable that is missing outside of the script.
  await expect(read("huge", { filter: (text) => text === wanted })).rejects.toThrow("wanted");
  await expect(read("huge", { filter: () => true })).rejects.toThrow("huge");
}, 30_000);

test("an endless loop in a function ends with the call", async () => {
  const { read } = readerOf({ log: LARGE }, AbortSignal.timeout(300));

  await expect(
    read("log", {
      filter: () => {
        for (;;);
      },
    }),
  ).rejects.toThrow("timeout");
});

test("other files are bytes that print as one line", async () => {
  const bytes = Uint8Array.from([0, 255, 1, 2]);
  const video = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from("ftypisom"),
    Buffer.alloc(9),
  ]);
  const { read } = readerOf({ "a.bin": bytes, "a.mp4": video });

  const value = (await read("a.bin")) as Uint8Array;
  expect([...value]).toEqual([0, 255, 1, 2]);
  expect(JSON.stringify({ value })).toMatch(/a\.bin.*4 bytes/u);
  expect(String(await read("a.mp4"))).toMatch(/video\/mp4.*watch/u);
  await expect(read("a.bin", { filter: () => true })).rejects.toThrow("a.bin");
});

test("an image shows itself once when the script prints it", async () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const { read, shown } = readerOf({ "dir/a.png": png });

  const image = (await read("dir/a.png")) as ReadImage;
  expect({ ...image }).toEqual({ type: "image", data: "aW1n", mimeType: "image/png" });
  expect(shown).toEqual([]);
  expect(JSON.stringify(image)).toContain("a.png: image/png. twice as large");
  JSON.stringify(image);
  expect(shown).toHaveLength(1);
});

test("a call that cannot work throws", async () => {
  const { read } = readerOf({ "a.txt": "one\n" });

  const missing = read("none.txt");
  await expect(missing).rejects.toThrow("none.txt");
  await expect(missing).rejects.not.toThrow("internal detail");
  await expect(read(null as never)).rejects.toThrow(TypeError);
  await expect(read("a.txt", { offset: 2 } as never)).rejects.toThrow("offset");
  await expect(read("a.txt", { filter: "one" } as never)).rejects.toThrow(TypeError);
});
