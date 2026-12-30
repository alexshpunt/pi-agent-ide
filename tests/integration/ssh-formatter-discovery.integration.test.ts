import { chmod } from "node:fs/promises";
import { expect, test } from "vitest";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";
import { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import { createSshToolConfigAccess } from "agent-ide-axi/backend/tool-config-access";
import { sshProjectExecutableAvailability } from "agent-ide-axi/backend/process-environment";
import { inspectSshRecipeEvidence } from "agent-ide-axi/backend/recipe-evidence";
import { FORMATTER_RECIPES } from "#src/plugins/pi-agent-ide-formatter/index.ts";

test("pooled formatter discovery uses the project for relative configuration and executable paths without a temporary directory", async () => {
  const fixture = await startSshFixture(
    {},
    {
      PI_CODING_AGENT_DIR: "relative-agent",
      TMPDIR: "/does-not-exist/formatter-probe",
      TEMP: "/does-not-exist/formatter-probe",
    },
  );
  const root = `ssh://fixture${fixture.workspace}`;
  const registry = new SshBackendRegistry([
    { id: "fixture", host: "fixture", workspace: fixture.workspace, configFile: fixture.config },
  ]);
  const owner = registry.resolve(root);
  if (!owner) throw new Error("Missing fixture owner");
  try {
    await owner.backend.write(
      `${fixture.workspace}/package.json`,
      Buffer.from('{"devDependencies":{"prettier":"1"}}'),
      null,
    );
    await owner.backend.write(
      `${fixture.workspace}/bin/owned`,
      Buffer.from("#!/bin/sh\nexit 0\n"),
      null,
    );
    await chmod(`${fixture.workspace}/bin/owned`, 0o755);

    const access = createSshToolConfigAccess(registry, undefined, true);
    const paths = await access.paths(root, "formatters");
    expect(paths.global).toBe(`${root}/relative-agent/extensions/pi-agent-ide/formatters.json`);
    expect(
      await sshProjectExecutableAvailability(
        owner.backend,
        fixture.workspace,
        [
          { command: ["owned"], env: { PATH: "bin" } },
          { command: ["./bin/owned"] },
          { command: ["missing-owned-command"], env: { PATH: "bin" } },
        ],
        undefined,
        true,
      ),
    ).toEqual([true, true, false]);
    const pooled = await inspectSshRecipeEvidence(
      owner.backend,
      fixture.workspace,
      FORMATTER_RECIPES,
      undefined,
      true,
    );
    const isolated = await inspectSshRecipeEvidence(
      owner.backend,
      fixture.workspace,
      FORMATTER_RECIPES,
    );
    expect([...pooled]).toEqual([...isolated]);
    expect(pooled.get("prettier")?.score).toBeGreaterThan(0);

    const cancelled = AbortSignal.abort();
    await expect(access.paths(root, "formatters", cancelled)).rejects.toBe(cancelled.reason);
    await expect(
      sshProjectExecutableAvailability(owner.backend, fixture.workspace, [], cancelled, true),
    ).rejects.toBe(cancelled.reason);
    await expect(
      inspectSshRecipeEvidence(
        owner.backend,
        fixture.workspace,
        FORMATTER_RECIPES,
        cancelled,
        true,
      ),
    ).rejects.toBe(cancelled.reason);
  } finally {
    await fixture.stop();
  }
}, 60_000);
