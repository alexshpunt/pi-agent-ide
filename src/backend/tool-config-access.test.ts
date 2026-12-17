import { afterEach, expect, test, vi } from "vitest";
import { SshBackendRegistry } from "./registry.ts";
import { SshBackend } from "./ssh.ts";
import { createSshToolConfigAccess } from "./tool-config-access.ts";

afterEach(() => vi.restoreAllMocks());

test("owned configuration callbacks forward their invocation signal", async () => {
  const registry = new SshBackendRegistry([
    { id: "fixture", host: "fixture", workspace: "/workspace" },
  ]);
  const access = createSshToolConfigAccess(registry);
  const failure = new Error("Stop before owner I/O");
  const environment = vi
    .spyOn(SshBackend.prototype, "temporaryEnvironment")
    .mockRejectedValue(failure);
  const read = vi.spyOn(SshBackend.prototype, "read").mockRejectedValue(failure);
  const controller = new AbortController();
  await expect(
    access.paths("ssh://fixture/workspace", "lsp-servers", controller.signal),
  ).rejects.toBe(failure);
  expect(environment.mock.calls[0]?.[0]?.signal).toBe(controller.signal);
  await expect(
    access.readText("ssh://fixture/workspace/config.json", controller.signal),
  ).rejects.toBe(failure);
  expect(read.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
});
test("config paths use the owner's pooled environment, including its agent override", async () => {
  const registry = new SshBackendRegistry([
    { id: "fixture", host: "fixture", workspace: "/C:/work", os: "windows" },
  ]);
  const environment = vi.spyOn(SshBackend.prototype, "temporaryEnvironment").mockResolvedValue({
    home: "/C:/Users/owner",
    temporary: "/C:/Temp",
    agentDirectory: "/D:/agent",
  });
  const paths = await createSshToolConfigAccess(registry).paths(
    "ssh://fixture/C:/work",
    "formatters",
  );
  expect(paths).toEqual({
    project: "ssh://fixture/C:/work/.pi/pi-agent-ide/formatters.json",
    global: "ssh://fixture/D:/agent/extensions/pi-agent-ide/formatters.json",
  });
  expect(environment).toHaveBeenCalledOnce();
});
