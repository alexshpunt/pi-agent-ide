import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const cli = path.join(path.dirname(import.meta.dirname), "bin/pi-restart-all.mjs");

test("reports completed versions, deferred agents and failures from restart endpoints", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rs-"));
  const registry = path.join(dir, `pi-herdr-reload-${process.getuid?.()}`);
  const bin = path.join(dir, "bin");
  const servers: Server[] = [];
  const requests: string[] = [];
  try {
    await mkdir(registry, { mode: 0o700 });
    await mkdir(bin);
    const names = ["done", "busy", "race", "failed", "badpath", "missing"];
    const list = JSON.stringify({
      terminals: names.map((name) => ({ address: `test/${name}`, state: "live", agent: "pi" })),
    });
    await writeFile(path.join(bin, "hc"), `#!/bin/sh\nprintf '%s' '${list}'\n`);
    await chmod(path.join(bin, "hc"), 0o700);
    for (const [index, name] of names.slice(0, -1).entries()) {
      const registration = `${process.pid}-${String(index).padStart(16, "0")}`;
      const socket = `${registration}.sock`;
      await writeFile(
        path.join(registry, `${registration}.json`),
        JSON.stringify({ pid: process.pid, terminal: name, socket }),
      );
      const server = createServer((client) => {
        client.once("data", (data) => {
          requests.push(String(data));
          if (name === "busy")
            return client.end(
              JSON.stringify({ status: "pending", error: "fixture background process" }) + "\n",
            );
          if (name === "failed")
            return client.end(
              JSON.stringify({ status: "failed", error: "fixture failure" }) + "\n",
            );
          const requestId = String(index + 1).padStart(32, "0");
          const resultFile = path.join(registry, `restart-${requestId}.json`);
          if (name === "badpath")
            return client.end(
              JSON.stringify({
                status: "starting",
                requestId,
                resultFile: path.join(dir, "other.json"),
              }) + "\n",
            );
          void (async () => {
            await writeFile(resultFile, "");
            client.end(JSON.stringify({ status: "starting", requestId, resultFile }) + "\n");
            await new Promise((resolve) => setTimeout(resolve, 200));
            const result =
              name === "race"
                ? { requestId, ok: false, pending: true, error: "fixture wait" }
                : { requestId, ok: true, beforeVersion: "1.0.0", afterVersion: "1.1.0" };
            await writeFile(`${resultFile}.tmp`, JSON.stringify(result));
            await rename(`${resultFile}.tmp`, resultFile);
          })();
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(path.join(registry, socket), resolve));
    }
    const result = await run(process.execPath, [cli], {
      env: { ...process.env, TMPDIR: dir, PATH: `${bin}:${process.env.PATH}` },
    }).then(
      (value) => ({ ...value, code: 0 }),
      (error: Error & { stdout: string; stderr: string; code: number }) => ({
        stdout: error.stdout,
        stderr: error.stderr,
        code: error.code,
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/Restarted: 1; pending: 2; failed: 2; not reachable: 1/);
    for (const name of names) expect(result.stdout).toContain(`test/${name}`);
    expect(result.stdout).toContain("1.0.0 → 1.1.0");
    expect(result.stdout).toContain("fixture background process");
    expect(result.stdout).toContain("fixture wait");
    expect(result.stdout).toContain("fixture failure");
    expect(requests).toEqual(Array(5).fill("restart\n"));
    await expect(
      readFile(path.join(registry, `restart-${"1".padStart(32, "0")}.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
test("a deferred restart alone succeeds without waiting for the agent", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rs-"));
  const registry = path.join(dir, `pi-herdr-reload-${process.getuid?.()}`);
  const bin = path.join(dir, "bin");
  const server = createServer((client) => {
    client.once("data", () =>
      client.end(JSON.stringify({ status: "pending", error: "fixture busy" }) + "\n"),
    );
  });
  try {
    await mkdir(registry, { mode: 0o700 });
    await mkdir(bin);
    const list = JSON.stringify({
      terminals: [{ address: "test/busy", state: "live", agent: "pi" }],
    });
    await writeFile(path.join(bin, "hc"), `#!/bin/sh\nprintf '%s' '${list}'\n`);
    await chmod(path.join(bin, "hc"), 0o700);
    const entry = `${process.pid}-abcdef0123456789`;
    await writeFile(
      path.join(registry, `${entry}.json`),
      JSON.stringify({ pid: process.pid, terminal: "busy", socket: `${entry}.sock` }),
    );
    await new Promise<void>((resolve) =>
      server.listen(path.join(registry, `${entry}.sock`), resolve),
    );
    const result = await run(process.execPath, [cli], {
      env: { ...process.env, TMPDIR: dir, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(result.stdout).toMatch(/Restarted: 0; pending: 1; failed: 0; not reachable: 0/);
    expect(result.stdout).toContain("fixture busy");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
