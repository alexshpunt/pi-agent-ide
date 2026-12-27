import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { requiredValue } from "pi-agent-invariant";
import { getCurrentTools, type Message } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  assistantMessage,
  getProviderSystemPrompt,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  PiRun,
  testArtifactsDir,
  text,
  toolCall,
  type PiIntegrationTestResult,
} from "./support/pi-runtime/native-pi-coding-agent-test.ts";
import { forceStandaloneIntegrationFile } from "./support/pi-runtime/standalone.ts";
import { expect, test } from "vitest";

const entry = path.resolve("src/pi-agent-ide.ts");
const probe = path.resolve("tests/integration/fixtures/ide-exposure-probe.ts");
const root = path.resolve(".tmp/ide-exposure");

function call(id: string, name: string, args: Record<string, unknown> = {}) {
  return assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });
}
function snapshot(result: PiIntegrationTestResult, id = "snapshot") {
  return JSON.parse(getToolResultText(result, id)) as {
    active: string[];
    callable: string[];
    tools: {
      name: string;
      exposure: string;
      namespace?: { name: string };
      annotations?: { readOnlyHint?: boolean };
    }[];
    nested?: { isError?: boolean; content?: unknown };
  };
}
function declarations(result: PiIntegrationTestResult, index = 0) {
  return getCurrentTools(result.providerRequests[index]?.messages as Message[]);
}

async function runCase(
  name: string,
  conversation: ReturnType<typeof assistantMessage>[],
  settings: Record<string, unknown> = {},
  disabled: string[] = [],
  selection?: string,
  gitChanges = false,
) {
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, "case-"));
  const agentDir = path.join(cwd, "agent");
  // Module selection happens when the extension loads, before the shared runner stages the case.
  const restoreRunner = disabled.length > 0 ? forceStandaloneIntegrationFile() : undefined;
  try {
    await mkdir(agentDir);
    await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(settings));
    await writeFile(path.join(cwd, "example.txt"), "native-exposure-marker\n");
    if (gitChanges) {
      execFileSync("git", ["init", "--quiet", cwd]);
      execFileSync("git", ["-C", cwd, "add", "example.txt"]);
      execFileSync("git", [
        "-C",
        cwd,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "Fixture",
      ]);
      await writeFile(path.join(cwd, "example.txt"), "native-exposure-marker\nadded change\n");
    }
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
      JSON.stringify({ disabled, noPostProcessing: true }),
    );
    return await new PiIntegrationTest({
      testName: name,
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [entry, probe, "builtin:codemode", "builtin:tool-search"],
      piCommand:
        selection === undefined
          ? undefined
          : path.resolve("tests/integration/support/pi-runtime/selected-host.sh"),
      environment: {
        PI_CODING_AGENT_DIR: agentDir,
        PI_AGENT_IDE_TEST_SELECTION: selection,
        PI_AGENT_IDE_TEST_HOST_COMMAND: process.env.PI_COMMAND ?? "pi",
      },
      conversation: [...conversation, assistantMessage([text("Done")])],
    }).run("Verify native IDE availability");
  } finally {
    restoreRunner?.();
    await rm(cwd, { recursive: true, force: true });
  }
}

test.each(["on", "only"])(
  "native IDE exposure with Codemode %s and a small budget",
  async (mode) => {
    const result = await runCase(
      `ide-exposure-${mode}`,
      [
        call("snapshot", "ide_exposure_probe", {
          target: "apply",
          args: { source: "removed" },
        }),
        call("apply", "apply", { source: "removed" }),
        call("script", "codemode", {
          code: 'text((await tools.read({path: "example.txt"})).text); text(await searchTools("stage", {namespace: "ide_git"})); text(await describeNamespace("ide_edit"));',
        }),
        call("discover", "tool_search", { query: "ide_debug debug", limit: 1 }),
        call("debug", "codemode", {
          code: 'text(await tools.debug({adapter: "debugpy", program: "example.txt"}));',
        }),
        call("after", "ide_exposure_probe"),
      ],
      { defaultTools: ["+codemode", "+tool_search"], codemode: { mode, inlineBudget: 0 } },
    );
    const state = snapshot(result);
    expect(state.active).not.toContain("debug");
    expect(state.active).not.toContain("stage");
    expect(state.active).toContain("tool_search");
    expect(state.callable).not.toContain("apply");
    expect(state.callable).toEqual(
      expect.arrayContaining([
        "read",
        "diff",
        "undo",
        "ast_search",
        "edit",
        "lsp",
        "debug",
        "stage",
        "unstage",
      ]),
    );
    expect(state.nested?.isError).toBe(true);
    for (const [name, exposure, namespace] of [
      ["read", "direct", "ide_read"],
      ["diff", "deferred", "ide_read"],
      ["undo", "deferred", "ide_edit"],
      ["ast_search", "deferred", "ide_ast_search"],
      ["lsp", "codemode", "ide_lsp"],
      ["search", "direct", "ide_search"],
      ["write", "direct", "ide_edit"],
      ["bash", "direct", "ide_terminal"],
      ["stage", "deferred", "ide_git"],
      ["unstage", "deferred", "ide_git"],
      ["debug", "deferred", "ide_debug"],
    ])
      expect(state.tools.find((tool) => tool.name === name)).toMatchObject({
        exposure,
        namespace: { name: namespace },
      });
    expect(state.tools.find((tool) => tool.name === "read")?.annotations?.readOnlyHint).toBe(false);
    for (const name of ["diff", "undo", "ast_search", "lsp", "edit"])
      expect(state.active).not.toContain(name);
    // The model uses the IDE tools only from scripts; other tools keep their declarations.
    for (const index of result.providerRequests.keys())
      expect(
        declarations(result, index)
          .map((tool) => tool.name)
          .sort(),
      ).toEqual(["codemode", "ide_exposure_probe", "tool_search"]);
    expect(state.tools.map((tool) => tool.name)).not.toContain("apply");
    expect(getToolExecution(result, "apply").isError).toBe(true);
    expect(getToolResultText(result, "script")).toContain("native-exposure-marker");
    expect(getToolResultText(result, "script")).not.toContain("third-party-stage-marker");
    expect(getToolResultText(result, "discover")).toContain("debug");
    expect(getToolExecution(result, "debug").isError).toBe(false);
    expect(snapshot(result, "after").active).toContain("debug");
  },
);

test("a discovered IDE tool stays in scripts and gets no direct declaration", async () => {
  const result = await runCase(
    "ide-script-discovery",
    [
      call("wrong-route", "codemode", {
        code: 'text((await tools.read({path: "example.txt"})).text); text(await tools.tool_search({query: "diff", limit: 1}));',
      }),
      call("script-route", "codemode", {
        code: 'const [diff, matches] = await Promise.all([tools.diff({before: "example.txt", after: "example.txt"}), searchTools("diff", {limit: 1, namespace: "ide_read"})]); text(JSON.stringify({diff, names: matches.map(({name}) => name), schema: Boolean(await describeTool("diff"))}));',
      }),
      call("direct-route", "tool_search", { query: "diff", limit: 1 }),
    ],
    { defaultTools: ["+codemode", "+tool_search"], codemode: { mode: "on", inlineBudget: 0 } },
  );
  expect(getToolExecution(result, "wrong-route").isError).toBe(true);
  expect(getToolResultText(result, "wrong-route")).toContain("native-exposure-marker");
  expect(getToolExecution(result, "script-route").isError).toBe(false);
  expect(getToolResultText(result, "script-route")).toContain(
    JSON.stringify({ diff: "", names: ["diff"], schema: true }),
  );
  expect(getToolResultText(result, "direct-route")).toContain("diff");
  expect(declarations(result, 3).map((tool) => tool.name)).not.toContain("diff");
});

test("deferred Git tools execute through native Codemode after namespace discovery", async () => {
  const result = await runCase(
    "ide-git-execution",
    [
      call("discover", "tool_search", { query: "ide_git stage unstage", limit: 2 }),
      call("git", "codemode", {
        code: `
          const command = "git diff --cached --quiet -- example.txt";
          const first = await tools.read({path: "example.txt", views: ["changes"]});
          const change = first.text.match(/CHANGE#[A-F0-9]+/)?.[0];
          await tools.stage({file: "example.txt", change});
          const stagedExitCode = (await tools.bash({command})).exit_code;
          const staged = await tools.read({path: "example.txt", views: ["changes"]});
          const next = staged.text.match(/CHANGE#[A-F0-9]+/)?.[0];
          await tools.unstage({file: "example.txt", change: next});
          const unstagedExitCode = (await tools.bash({command})).exit_code;
          text(JSON.stringify({stagedExitCode, unstagedExitCode}));
        `,
      }),
    ],
    { defaultTools: ["+codemode"] },
    [],
    undefined,
    true,
  );
  expect(getToolResultText(result, "discover")).not.toContain("stage_note");
  expect(getToolExecution(result, "git").isError).toBe(false);
  expect(getToolResultText(result, "git")).toContain(
    JSON.stringify({ stagedExitCode: 1, unstagedExitCode: 0 }),
  );
});

test.each(["settings", "modules"])(
  "disabled IDE tools have no nested or discovery path (%s)",
  async (source) => {
    const result = await runCase(
      `ide-disabled-${source}`,
      [
        call("snapshot", "ide_exposure_probe", {
          target: "debug",
          args: { adapter: "debugpy", program: "example.txt" },
        }),
        call("script", "codemode", {
          code: 'text(await searchTools("debug", {namespace: "ide_debug"})); text(await searchTools("stage", {namespace: "ide_git"})); text(ALL_TOOLS.map(t => t.name));',
        }),
      ],
      {
        defaultTools: [
          "+codemode",
          ...(source === "settings" ? ["-debug", "-stage", "-unstage"] : []),
        ],
      },
      source === "modules" ? ["ide.debugger", "ide.changes"] : [],
    );
    const state = snapshot(result);
    expect(state.callable).not.toContain("debug");
    expect(state.callable).not.toContain("stage");
    expect(state.callable).not.toContain("unstage");
    expect(state.nested?.isError).toBe(true);
    expect(getToolResultText(result, "script")).not.toMatch(/"(?:debug|stage|unstage)"/);
  },
);

test.each(["exclude", "allow"])(
  "native CLI selection removes every callable path (%s)",
  async (selection) => {
    const result = await runCase(
      `ide-cli-${selection}`,
      [
        call("snapshot", "ide_exposure_probe", {
          target: "debug",
          args: { adapter: "debugpy", program: "example.txt" },
        }),
        call("script", "codemode", {
          code: 'text(await searchTools("debug", {namespace: "ide_debug"})); text(await searchTools("stage", {namespace: "ide_git"}));',
        }),
      ],
      { defaultTools: ["+codemode", "+debug", "+stage", "+unstage"] },
      [],
      selection,
    );
    const state = snapshot(result);
    expect(state.tools.map((tool) => tool.name)).not.toContain("debug");
    expect(state.tools.map((tool) => tool.name)).not.toContain("stage");
    expect(state.nested?.isError).toBe(true);
    expect(getToolResultText(result, "script")).not.toMatch(/"(?:debug|stage|unstage)"/);
    const guidance =
      /<ide_discovery>\n([\s\S]*?)\n<\/ide_discovery>/u.exec(
        getProviderSystemPrompt(result),
      )?.[1] ?? "";
    // Allowed active tools can still have usage guidance; excluded tools must not appear.
    expect(guidance).not.toMatch(/\b(?:debug|stage|unstage)\b/u);
  },
);

test("no-builtin-tools retains IDE tools and no-tools denies all calls", async () => {
  const extensions = await runCase(
    "ide-no-builtins",
    [call("snapshot", "ide_exposure_probe")],
    {},
    [],
    "no-builtins",
  );
  expect(snapshot(extensions).callable).toEqual(expect.arrayContaining(["read", "diff", "debug"]));
  const disabled = await runCase(
    "ide-no-tools",
    [call("snapshot", "ide_exposure_probe")],
    {},
    [],
    "no-tools",
  );
  expect(declarations(disabled)).toEqual([]);
  expect(getToolExecution(disabled, "snapshot").isError).toBe(true);
});

test("defaultTools + activates a deferred tool but later deactivation is respected", async () => {
  const result = await runCase(
    "ide-explicit-activation",
    [
      call("snapshot", "ide_exposure_probe", { deactivate: "debug" }),
      call("after", "ide_exposure_probe"),
    ],
    { defaultTools: ["-codemode", "+debug"] },
  );
  expect(declarations(result).map((tool) => tool.name)).toContain("debug");
  expect(snapshot(result, "after").active).not.toContain("debug");
  expect(snapshot(result, "after").callable).toContain("debug");
});

test("resume keeps discovered tools and applies CLI tool selections and exclusions", async () => {
  const recorded = await runCase(
    "ide-resume-recording",
    [
      call("discover", "tool_search", { query: "ide_debug debug", limit: 1 }),
      call("snapshot", "ide_exposure_probe"),
    ],
    { defaultTools: ["-codemode"] },
  );
  expect(snapshot(recorded).active).toContain("debug");
  const transcript = requiredValue((await PiRun.open(recorded.artifacts.directory)).session);
  const resume = async (tools?: string[], defaultTools: string[] = []) => {
    const cwd = await mkdtemp(path.join(root, "resume-"));
    const agentDir = path.join(cwd, "agent");
    const previousCwd = process.cwd();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    let session: AgentSession | undefined;
    try {
      await mkdir(agentDir);
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ defaultTools: ["-codemode", ...defaultTools] }),
      );
      await writeFile(path.join(cwd, "recorded.jsonl"), transcript);
      process.chdir(cwd);
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const settingsManager = SettingsManager.create(cwd, agentDir);
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        additionalExtensionPaths: [entry],
        extensionFactories: [createCodemodeExtension(), createToolSearchExtension()],
      });
      await loader.reload();
      session = (
        await createAgentSession({
          cwd,
          agentDir,
          settingsManager,
          resourceLoader: loader,
          sessionManager: SessionManager.open(path.join(cwd, "recorded.jsonl"), cwd, cwd),
          ...(tools === undefined ? {} : { tools }),
        })
      ).session;
      await session.bindExtensions({
        onError: (error) => {
          throw new Error(error.error);
        },
      });
      return { active: session.getActiveToolNames(), callable: session.getCallableToolNames() };
    } finally {
      session?.dispose();
      process.chdir(previousCwd);
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(cwd, { recursive: true, force: true });
    }
  };

  // A discovered deferred tool stays active without rediscovery.
  const plain = await resume();
  expect(plain.active).toEqual(expect.arrayContaining(["debug", "tool_search"]));
  // A relative removal changes the restored declarations, even when settings request the tool.
  const removed = await resume(["-debug"], ["+debug"]);
  expect(removed.active).not.toContain("debug");
  expect(removed.callable).toContain("debug");
  // A relative addition extends the restored set.
  const added = await resume(["+unstage"]);
  expect(added.active).toEqual(expect.arrayContaining(["debug", "unstage"]));
  // An explicit allowlist replaces the restored set.
  const allowed = await resume(["read", "tool_search"]);
  expect(allowed.active).not.toContain("debug");
  expect(allowed.callable).not.toContain("debug");
  // Settings exclusions are not reactivated by the restored transcript.
  const excluded = await resume(undefined, ["-debug"]);
  expect(excluded.active).not.toContain("debug");
  expect(excluded.callable).not.toContain("debug");
}, 180_000);

test("discovered activation follows the resumed branch and exclusions survive reload", async () => {
  const recorded = await runCase(
    "ide-lifecycle-recording",
    [
      call("before", "ide_exposure_probe"),
      call("discover", "tool_search", { query: "ide_debug debug", limit: 1 }),
      call("snapshot", "ide_exposure_probe"),
    ],
    { defaultTools: ["-codemode"] },
  );
  const persisted = await PiRun.open(recorded.artifacts.directory);
  expect(persisted.session).toBeDefined();
  const cwd = await mkdtemp(path.join(root, "lifecycle-"));
  const agentDir = path.join(cwd, "agent");
  const previousCwd = process.cwd();
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  let session: AgentSession | undefined;
  try {
    await mkdir(agentDir);
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-codemode"] }),
    );
    await writeFile(path.join(cwd, "recorded.jsonl"), requiredValue(persisted.session));
    process.chdir(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const manager = SessionManager.open(path.join(cwd, "recorded.jsonl"), cwd, cwd);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      additionalExtensionPaths: [entry],
      extensionFactories: [createCodemodeExtension(), createToolSearchExtension()],
    });
    await loader.reload();
    session = (
      await createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader: loader,
        sessionManager: manager,
      })
    ).session;
    await session.bindExtensions({
      onError: (error) => {
        throw new Error(error.error);
      },
    });
    const discoveredLeaf = requiredValue(manager.getLeafId());
    await session.navigateTree(discoveredLeaf, { summarize: false });
    expect(session.getActiveToolNames()).toContain("debug");
    const beforeDiscovery = requiredValue(
      manager
        .getBranch()
        .find(
          (item) =>
            item.type === "message" &&
            item.message.role === "toolResult" &&
            item.message.toolCallId === "before",
        ),
    );
    await session.navigateTree(beforeDiscovery.id, { summarize: false });
    expect(session.getActiveToolNames()).not.toContain("debug");
    expect(session.getCallableToolNames()).toContain("debug");
    await session.navigateTree(discoveredLeaf, { summarize: false });
    expect(session.getActiveToolNames()).toContain("debug");
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-codemode", "-debug", "-stage", "-unstage"] }),
    );
    await session.reload();
    expect(session.getCallableToolNames()).not.toContain("debug");
    expect(session.getActiveToolNames()).not.toContain("debug");
    expect(session.getAllTools().find((tool) => tool.name === "debug")?.exposure).toBe("hidden");
    await session.navigateTree(discoveredLeaf, { summarize: false });
    expect(session.getActiveToolNames()).not.toContain("debug");
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-codemode", "+debug"] }),
    );
    await session.reload();
    expect(session.getActiveToolNames()).toContain("debug");
    expect(session.getAllTools().find((tool) => tool.name === "debug")?.namespace?.name).toBe(
      "ide_debug",
    );
  } finally {
    session?.dispose();
    process.chdir(previousCwd);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
  }
});
