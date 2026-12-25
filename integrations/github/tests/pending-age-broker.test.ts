import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BrokerState, PendingCi } from "#github/broker/store.ts";
import { githubPackageRoot } from "./fixtures/package-root.ts";

it("distinguishes fresh and delayed pending deliveries, including pre-timestamp records", async () => {
  const root = await mkdtemp(join(tmpdir(), "broker-age-"));
  const repo = join(root, "repo");
  const socketPath = join(root, "broker.sock");
  const stateFile = join(root, "state.json");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/repo.git"]);
  await writeFile(
    join(repo, ".linear-project"),
    JSON.stringify({ workspace: "acme", project: "p1" }),
  );
  const legacy: PendingCi = {
    type: "ci",
    id: "legacy",
    project: "p2",
    message: "old notification",
  };
  await writeFile(stateFile, JSON.stringify({ version: 1, branches: {}, pending: [legacy] }), {
    mode: 0o600,
  });
  const child = fork(
    join(githubPackageRoot, "tests/pending-age-broker-process.fixture.ts"),
    [root, socketPath],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const exited = new Promise<string>((resolve) => {
    child.once("exit", (code, signal) => resolve(`code ${code}, signal ${signal}`));
    child.once("error", (error) => resolve(error.message));
  });
  const waitMessage = async (value: string) => {
    const result = await Promise.race([
      once(child, "message").then(([message]: unknown[]) => ({ message })),
      exited.then((reason) => ({ reason })),
    ]);
    if ("reason" in result) throw new Error(`broker exited: ${result.reason}; ${errors}`);
    if (result.message !== value)
      throw new Error(`unexpected child message: ${String(result.message)}; ${errors}`);
  };
  const receive = async (project: string) => {
    const socket = connect(socketPath);
    await once(socket, "connect");
    socket.write(`${JSON.stringify({ type: "subscribe", projects: [project] })}\n`);
    const chunk = await new Promise<Buffer>((resolve) => socket.once("data", resolve));
    const event = JSON.parse(String(chunk).trim()) as PendingCi;
    socket.destroy();
    return event;
  };
  let stage = "ready";
  const watchdog = setTimeout(
    () => console.error(`broker test stalled at ${stage}; ${errors}`),
    5_000,
  );
  watchdog.unref();
  try {
    await waitMessage("ready");
    stage = "event";
    child.send("emit");
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(state.pending.some((item) => item.project === "p1")).toBe(true);
    });
    stage = "fresh delivery";
    const fresh = await receive("p1");
    expect(fresh.message).toContain("fixture failure");
    expect(fresh.message).not.toContain("[Queued");
    expect(typeof fresh.createdAt).toBe("number");
    stage = "advance clock";
    const advanced = waitMessage("advanced");
    child.send("advance");
    await advanced;
    stage = "delayed delivery";
    const delayed = await receive("p1");
    expect(delayed.id).toBe(fresh.id);
    expect(delayed.message).toContain("2 days ago");
    expect(delayed.message).toContain(new Date(fresh.createdAt ?? 0).toISOString());
    expect(delayed.message).toContain(fresh.message);
    stage = "legacy delivery";
    const old = await receive("p2");
    expect(old.message).toContain("original time unknown");
    expect(old.message).toContain(legacy.message);
    const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
    expect(state.pending.find((item) => item.id === fresh.id)?.message).toBe(fresh.message);
  } finally {
    stage = "shutdown";
    if (child.connected) child.send("stop");
    await exited;
    clearTimeout(watchdog);
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
