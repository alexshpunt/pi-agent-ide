import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { TaskState } from "#agent-data/task-state/service.ts";
import { publishBinding, recordAgent } from "#agent-data/task-binding/agents.ts";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

afterEach(() => vi.unstubAllEnvs());
describe("bound agents", () => {
  it("labels and clears the local terminal and records its Herdr address", async () => {
    const { folder, dispose } = await temporaryFolder("binding-hc");
    disposers.push(dispose);
    const log = path.join(folder, "calls");
    await writeFile(
      path.join(folder, "circus"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "$HC_TEST_LOG"\n`,
      {
        mode: 0o755,
      },
    );
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TEST_LOG", log);
    vi.stubEnv("HC_TERMINAL_ID", "t4");
    const events = createEventBus();
    events.on("herdr:bridge", (event: unknown) => {
      (event as { provide: (bridge: unknown) => void }).provide({
        origin: () => Promise.resolve({ terminal: "host/t4", machine: "host" }),
      });
    });
    const local = createLocalProviders({ folder: path.join(folder, "data"), taskPrefix: "APP" });
    const state = new TaskState(
      () => Promise.resolve({ key: "local", ...local }),
      () => "test",
    );
    expect(await publishBinding({ events }, state, { cwd: folder }, "session-1", "APP-1")).toEqual(
      [],
    );
    expect(await publishBinding({ events }, state, { cwd: folder }, "session-1")).toEqual([]);
    expect(await readFile(log, "utf8")).toEqual(
      "label t4 herdr.task=APP-1\nlabel t4 herdr.task=\n",
    );
    expect((await local.state.readSection("APP-1", "agents"))?.body).toContain("herdr:host/t4");
  });

  it("records a local App origin whose machine field is null", async () => {
    const { folder, dispose } = await temporaryFolder("binding-local-app");
    disposers.push(dispose);
    await writeFile(
      path.join(folder, "circus"),
      '#!/bin/sh\nif [ "$1" = server ]; then printf \'%s\\n\' \'{"core":{"name":"workstation"}}\'; fi\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TERMINAL_ID", "t4");
    const events = createEventBus();
    events.on("herdr:bridge", (event: unknown) => {
      (event as { provide: (bridge: unknown) => void }).provide({
        origin: () => Promise.resolve({ terminal: "t4", machine: null }),
      });
    });
    const local = createLocalProviders({ folder: path.join(folder, "data"), taskPrefix: "APP" });
    const state = new TaskState(
      () => Promise.resolve({ key: "local", ...local }),
      () => "test",
    );
    expect(await publishBinding({ events }, state, { cwd: folder }, "session-1", "APP-1")).toEqual(
      [],
    );
    expect((await local.state.readSection("APP-1", "agents"))?.body).toContain(
      "session session-1 | terminal: herdr:t4 | machine: workstation",
    );
  });

  it("does not authorize a whole-section overwrite after a background agent update", async () => {
    const { folder, dispose } = await temporaryFolder("binding-observation");
    disposers.push(dispose);
    const local = createLocalProviders({ folder, taskPrefix: "APP" });
    const state = new TaskState(
      () => Promise.resolve({ key: "local", ...local }),
      () => "test",
    );
    const address = {
      kind: "section" as const,
      identifier: "APP-1",
      section: "agents",
      source: "task://APP-1/agents",
    };
    await state.writeWhole({ cwd: folder }, address, "seen");
    await recordAgent(state, { cwd: folder }, "APP-1", {
      session: "a",
      terminal: "host/t1",
      machine: "host",
      time: "2026-01-01T00:00:00Z",
    });
    await expect(state.writeWhole({ cwd: folder }, address, "stale")).rejects.toMatchObject({
      code: "TASK_MEMORY_CONFLICT",
    });
    expect((await local.state.readSection("APP-1", "agents"))?.body).toContain("host/t1");
  });

  it("retains both sessions when two writers race", async () => {
    const { folder, dispose } = await temporaryFolder("binding-race");
    disposers.push(dispose);
    const local = createLocalProviders({ folder, taskPrefix: "APP" });
    const state = new TaskState(
      () => Promise.resolve({ key: "local", ...local }),
      () => "test",
    );
    await Promise.all(
      ["a", "b"].map((session) =>
        recordAgent(state, { cwd: folder }, "APP-1", {
          session,
          terminal: `host/${session}`,
          machine: "host",
          time: "2026-01-01T00:00:00Z",
        }),
      ),
    );
    const body = (await local.state.readSection("APP-1", "agents"))?.body;
    expect(body).toContain("host/a");
    expect(body).toContain("host/b");
  });

  it("keeps other sessions and replaces only the current session on rebind", async () => {
    const { folder, dispose } = await temporaryFolder("bound-agents");
    disposers.push(dispose);
    const local = createLocalProviders({ folder, taskPrefix: "APP" });
    const state = new TaskState(
      () => Promise.resolve({ key: "local", ...local }),
      () => "test",
    );
    const call = { cwd: "/project" };
    await recordAgent(state, call, "APP-1", {
      session: "session-a",
      terminal: "host/t1",
      machine: "host",
      time: "2026-01-01T00:00:00.000Z",
    });
    await recordAgent(state, call, "APP-1", {
      session: "session-b",
      terminal: "host/t2",
      machine: "host",
      time: "2026-01-01T00:00:00.000Z",
    });
    await recordAgent(state, call, "APP-1", {
      session: "session-a",
      terminal: "other/t3",
      machine: "other",
      time: "2026-01-02T00:00:00.000Z",
    });
    const body = (await local.state.readSection("APP-1", "agents"))?.body ?? "";
    expect(body).toContain("session-b");
    expect(body).toContain("host/t2");
    expect(body).toContain("other/t3");
    expect(body).not.toContain("host/t1");
    expect(body.match(/session-a/g)).toHaveLength(1);
  });
});
