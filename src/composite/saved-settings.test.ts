import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { watchExternalChanges } from "./saved-settings.ts";

test("a disposed SDK session stops watching even without a shutdown event", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "ide-watch-dispose-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(cwd, "agent"));
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const on = ((event: string, handler: (...args: never[]) => unknown) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  }) as ExtensionAPI["on"];
  let stale = false;
  let probes = 0;
  const context: Partial<ExtensionContext> = {
    cwd,
    get hasUI() {
      probes++;
      if (stale) throw new Error("fixture runtime disposed");
      return false;
    },
  };
  watchExternalChanges(
    { on },
    [],
    [],
    () => undefined,
    () => undefined,
  );
  try {
    const start = handlers.get("session_start");
    if (!start) throw new Error("Missing session_start handler");
    await start({} as never, context as never);
    stale = true;
    await vi.waitFor(() => expect(probes).toBeGreaterThan(0), { timeout: 3000 });
    const stoppedAt = probes;
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(probes).toBe(stoppedAt);
  } finally {
    handlers.get("session_shutdown")?.({} as never, context as never);
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});
