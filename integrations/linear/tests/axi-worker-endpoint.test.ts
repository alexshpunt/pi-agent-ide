import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { workerEndpoint, type EndpointEnvironment } from "#linear/axi-worker-endpoint.ts";

let root: string;
const script = { path: "/opt/linear-axi/dist/worker.js", version: "1700000000000:4096" };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "axw-endpoint-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const linux = (): EndpointEnvironment => ({
  platform: "linux",
  env: { XDG_RUNTIME_DIR: root },
  uid: process.getuid?.(),
});

test("Pis of one backend build reach the same endpoint and another build reaches another", async () => {
  const first = await workerEndpoint(script, linux());
  expect(first).toBeDefined();
  expect(await workerEndpoint(script, linux())).toBe(first);
  expect(await workerEndpoint({ ...script, version: "1700000009999:4096" }, linux())).not.toBe(
    first,
  );
  expect(await workerEndpoint({ ...script, path: "/other/dist/worker.js" }, linux())).not.toBe(
    first,
  );
});

test.skipIf(process.platform === "win32")(
  "the socket lives in a directory only the user can enter",
  async () => {
    const endpoint = await workerEndpoint(script, linux());
    const directory = path.dirname(endpoint ?? "");
    expect(directory.startsWith(root)).toBe(true);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  },
);

test.skipIf(process.platform === "win32")(
  "a directory that others can enter is not used",
  async () => {
    const endpoint = await workerEndpoint(script, linux());
    await chmod(path.dirname(endpoint ?? ""), 0o755);
    expect(await workerEndpoint(script, linux())).toBeUndefined();
  },
);

test("an endpoint path beyond the socket limit is not used", async () => {
  const deep = path.join(root, "x".repeat(120));
  expect(
    await workerEndpoint(script, { ...linux(), env: { XDG_RUNTIME_DIR: deep } }),
  ).toBeUndefined();
});

test("on Windows the pipe name comes from a secret kept in the user's profile", async () => {
  const windows = (): EndpointEnvironment => ({
    platform: "win32",
    env: { LOCALAPPDATA: root },
    uid: undefined,
  });
  const pipe = await workerEndpoint(script, windows());
  expect(pipe).toMatch(/^\\\\\.\\pipe\\pi-agent-ide-linear-axi-[0-9a-f]{32}$/u);
  expect(await workerEndpoint(script, windows())).toBe(pipe);
  expect(await workerEndpoint({ ...script, version: "1:1" }, windows())).not.toBe(pipe);
  // Another user's profile holds another secret, so its pipe name differs.
  const other = await mkdtemp(path.join(tmpdir(), "axw-endpoint-"));
  try {
    expect(await workerEndpoint(script, { ...windows(), env: { LOCALAPPDATA: other } })).not.toBe(
      pipe,
    );
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});
