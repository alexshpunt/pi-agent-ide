import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ResourceError } from "pi-agent-resource";
import { afterEach, expect, test } from "vitest";

import { createFilesystemReadResolver, createFilesystemWriteResolver } from "./resolver.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const resolver = createFilesystemWriteResolver({
  convert: ({ bytes }) =>
    Promise.resolve([{ type: "text", text: Buffer.from(bytes).toString("utf8") }]),
});

async function openFile(filePath: string) {
  const attempt = await resolver.tryResolve(filePath, { cwd: path.dirname(filePath) });
  if (attempt.kind !== "resolved" || attempt.resource.write === undefined)
    throw new Error("not a writable file");
  return attempt.resource as typeof attempt.resource & {
    write: NonNullable<typeof attempt.resource.write>;
  };
}

test("a write refuses to replace a file another process changed after the read", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-agent-filesystem-"));
  directories.push(directory);
  const filePath = path.join(directory, "shared.txt");
  await writeFile(filePath, "first\n");
  const mine = await openFile(filePath);
  const theirs = await openFile(filePath);
  await mine.read?.({});
  await theirs.read?.({});

  await theirs.write([{ type: "text", text: "their edit\n" }], {});
  const refused = mine.write([{ type: "text", text: "my edit\n" }], {});

  await expect(refused).rejects.toBeInstanceOf(ResourceError);
  await expect(refused).rejects.toMatchObject({ code: "RESOURCE_CHANGED", effect: "not-applied" });
  expect(await readFile(filePath, "utf8")).toBe("their edit\n");
  // A second write from the same read continues from what this process wrote.
  await theirs.write([{ type: "text", text: "their second edit\n" }], {});
  expect(await readFile(filePath, "utf8")).toBe("their second edit\n");
});

test("creating a file refuses to replace a peer's creation after observing absence", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-agent-filesystem-"));
  directories.push(directory);
  const filePath = path.join(directory, "shared.txt");
  const mine = await openFile(filePath);
  await expect(mine.read?.({})).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(filePath, "their new file\n");

  await expect(mine.write([{ type: "text", text: "my new file\n" }], {})).rejects.toMatchObject({
    code: "RESOURCE_CHANGED",
    effect: "not-applied",
  });
  expect(await readFile(filePath, "utf8")).toBe("their new file\n");
});

test("a write refuses a changed file also when the host could convert it from its path", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-agent-filesystem-"));
  directories.push(directory);
  const filePath = path.join(directory, "shared.txt");
  await writeFile(filePath, "first\n");
  const fromPath = createFilesystemWriteResolver({
    convert: () => Promise.resolve([{ type: "text", text: "from bytes" }]),
    convertFile: () => Promise.resolve([{ type: "text", text: "from the path" }]),
  });
  const attempt = await fromPath.tryResolve(filePath, { cwd: directory });
  if (attempt.kind !== "resolved" || attempt.resource.write === undefined)
    throw new Error("not a writable file");
  await attempt.resource.read?.({});
  await writeFile(filePath, "their edit\n");

  await expect(
    attempt.resource.write([{ type: "text", text: "my edit\n" }], {}),
  ).rejects.toMatchObject({ code: "RESOURCE_CHANGED", effect: "not-applied" });
  expect(await readFile(filePath, "utf8")).toBe("their edit\n");
});

test("a slow conversion from the path does not hold back a write of the file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-agent-filesystem-"));
  directories.push(directory);
  const filePath = path.join(directory, "shared.txt");
  await writeFile(filePath, "first\n");
  // The conversion from the path stays pending until the write is done.
  let finishProbe = (_text: string): void => undefined;
  const probe = new Promise<string>((resolve) => (finishProbe = resolve));
  let probeStarted = (): void => undefined;
  const probing = new Promise<void>((resolve) => (probeStarted = resolve));
  const host = {
    convert: () => Promise.resolve([{ type: "text" as const, text: "from bytes" }] as const),
    convertFile: async () => {
      probeStarted();
      return [{ type: "text" as const, text: await probe }] as const;
    },
  };
  const reader = await createFilesystemReadResolver(host).tryResolve(filePath, { cwd: directory });
  const writer = await createFilesystemWriteResolver(host).tryResolve(filePath, { cwd: directory });
  if (reader.kind !== "resolved" || writer.kind !== "resolved") throw new Error("not resolved");
  const reading = reader.resource.read?.({});
  await probing;

  await writer.resource.write?.([{ type: "text", text: "second\n" }], {});

  expect(await readFile(filePath, "utf8")).toBe("second\n");
  finishProbe("from the path");
  await expect(reading).resolves.toEqual([{ type: "text", text: "from the path" }]);
});

test("a directory read lists its entries; directory names end with a slash", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pi-agent-filesystem-"));
  directories.push(directory);
  await mkdir(path.join(directory, "sub"));
  await writeFile(path.join(directory, "file.txt"), "");
  const attempt = await resolver.tryResolve(directory, { cwd: directory });
  if (attempt.kind !== "resolved") throw new Error("not resolved");
  expect(attempt.resource.entries).toBeUndefined();
  await attempt.resource.read?.({});
  expect([...(attempt.resource.entries ?? [])].sort()).toEqual(["file.txt", "sub/"]);
});
