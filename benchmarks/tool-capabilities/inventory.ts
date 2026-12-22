import { execFileSync } from "node:child_process";
import { chmod, copyFile, readFile, realpath, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import type * as PiSdk from "@earendil-works/pi-coding-agent";
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { schemaShape } from "./validation.ts";

/** Structural live inventory, excluding agent-facing wording. */
export interface Inventory {
  pi: string;
  tools: { name: string; namespace: string; exposure: string; parameters: unknown }[];
}

/** Load Unity and discover a fixture MCP tool without model inference. */
export async function unityInventory(repository: string, command = "pi"): Promise<Inventory> {
  const runtime = await piRuntime(command);
  const sdk = (await import(pathToFileURL(runtime.sdk).href)) as typeof PiSdk;
  const root = await mkdtemp(path.join(tmpdir(), "unity-inventory-"));
  const cli = path.join(root, "unity");
  await copyFile(path.join(repository, "integrations/unity/tests/schema-cli.mjs"), cli);
  await chmod(cli, 0o755);
  const prior = {
    cwd: process.cwd(),
    agent: process.env.PI_CODING_AGENT_DIR,
    cli: process.env.PI_UNITY_CLI,
  };
  process.chdir(root);
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.PI_UNITY_CLI = cli;
  let session: AgentSession | undefined;
  let api: ExtensionAPI | undefined;
  try {
    const settingsManager = sdk.SettingsManager.inMemory({ defaultTools: ["unity_search"] });
    const loader = new sdk.DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [path.join(repository, "integrations/unity/src/index.ts")],
      extensionFactories: [
        (value) => {
          api = value;
        },
      ],
    });
    await loader.reload();
    if (loader.getExtensions().errors.length)
      throw Error(JSON.stringify(loader.getExtensions().errors));
    ({ session } = await sdk.createAgentSession({
      cwd: root,
      agentDir: root,
      resourceLoader: loader,
      settingsManager,
      sessionManager: sdk.SessionManager.inMemory(root),
    }));
    await session.bindExtensions({});
    if (!api) throw Error("Unity inventory observer did not load");
    api.setActiveTools(["unity_search"]);
    const search = session.agent.state.tools.find((tool) => tool.name === "unity_search");
    if (!search) throw Error("Unity search was not activated");
    const result = await search.execute("inventory", {
      path: `unity://project/${encodeURIComponent("/projects/Fixture")}/tools`,
      query: "fixture",
    });
    if (result.isError) throw Error(`Unity fixture discovery failed: ${JSON.stringify(result)}`);
    return {
      pi: runtime.version,
      tools: api
        .getAllTools()
        .filter((tool) => tool.namespace?.name === "unity" && tool.exposure !== "hidden")
        .map((tool) => ({
          name: tool.name,
          namespace: tool.namespace?.name ?? "",
          exposure: tool.exposure,
          parameters: schemaShape(tool.parameters),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  } finally {
    process.chdir(prior.cwd);
    if (prior.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior.agent;
    if (prior.cli === undefined) delete process.env.PI_UNITY_CLI;
    else process.env.PI_UNITY_CLI = prior.cli;
    if (session) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** Resolve an installed CLI and matching SDK, or the checkout SDK when no global CLI is present. */
export async function piRuntime(
  command = "pi",
): Promise<{ directory: string; sdk: string; cli: string; version: string }> {
  const candidates: string[] = [];
  try {
    candidates.push(
      execFileSync("which", [command], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: process.env.PATH?.split(path.delimiter)
            .filter((entry) => !entry.endsWith("/node_modules/.bin"))
            .join(path.delimiter),
        },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
  } catch (error) {
    if (command !== "pi") throw error;
  }
  if (command === "pi" && candidates.length === 0)
    candidates.push(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
  for (const candidate of candidates) {
    let entrypoint = await realpath(candidate);
    // pnpm's POSIX shim executes a CLI relative to its own .bin directory. Do not
    // execute or source the launcher: only accept its explicit Pi package target.
    const source = await readFile(entrypoint, "utf8");
    const target = source.match(/"\$basedir\/(\.\.\/@earendil-works\/pi-coding-agent\/[^"\n]+)"/);
    if (target?.[1]) entrypoint = await realpath(path.resolve(path.dirname(entrypoint), target[1]));
    let directory = path.dirname(entrypoint);
    while (directory !== path.dirname(directory)) {
      let manifest: { name: string; version: string; bin?: { pi?: string } } | undefined;
      try {
        manifest = JSON.parse(
          await readFile(path.join(directory, "package.json"), "utf8"),
        ) as typeof manifest;
      } catch {
        /* Keep looking above this entrypoint. */
      }
      if (manifest?.name === "@earendil-works/pi-coding-agent" && manifest.bin?.pi) {
        if (target && (await realpath(path.join(directory, manifest.bin.pi))) !== entrypoint)
          throw Error("Launcher target does not match the package CLI");
        await realpath(path.join(directory, "dist/index.js"));
        return {
          directory,
          sdk: path.join(directory, "dist/index.js"),
          cli: path.join(directory, manifest.bin.pi),
          version: manifest.version,
        };
      }
      directory = path.dirname(directory);
    }
  }
  throw Error(`Cannot find the SDK for ${command}`);
}

/** Route identity only: the inventory never calls the model. */
const mediaRouteModel = {
  provider: "openai-codex",
  id: "gpt-6.3-astra",
  name: "gpt-6.3-astra",
  api: "openai-codex-responses" as const,
  baseUrl: "http://127.0.0.1:9",
  reasoning: false,
  input: ["text" as const, "image" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 272_000,
  maxTokens: 1024,
};

/** Load the IDE without a prompt or model call and collect real tool structures. */
export async function toolInventory(repository: string, command = "pi"): Promise<Inventory> {
  return ideInventory(repository, command, "ide");
}

/**
 * Load the optional Herdr integration with the IDE and inspect its registered tool schemas, as a
 * headless or a visible session registers them.
 */
export async function herdrInventory(
  repository: string,
  command: string,
  headless: boolean,
): Promise<Inventory> {
  // Herdr reads this when it registers its tools. The calling session must not decide the result.
  const previous = process.env.HERDR_HEADLESS;
  if (headless) process.env.HERDR_HEADLESS = "1";
  else delete process.env.HERDR_HEADLESS;
  try {
    return await ideInventory(repository, command, "herdr");
  } finally {
    if (previous === undefined) delete process.env.HERDR_HEADLESS;
    else process.env.HERDR_HEADLESS = previous;
  }
}

/** Load optional web search with the IDE and inspect its registered tool schemas. */
export async function webSearchInventory(repository: string, command = "pi"): Promise<Inventory> {
  return ideInventory(repository, command, "web-search");
}

/** Load the IDE on a route that takes media, where `listen` and `watch` register. */
export async function mediaInventory(repository: string, command = "pi"): Promise<Inventory> {
  return ideInventory(repository, command, "av");
}

async function ideInventory(
  repository: string,
  command: string,
  integration: "ide" | "herdr" | "web-search" | "av",
): Promise<Inventory> {
  const runtime = await piRuntime(command);
  const sdk = (await import(pathToFileURL(runtime.sdk).href)) as typeof PiSdk;
  const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = sdk;
  // Keep the session outside the checkout: semantic search treats a project inside an indexed
  // parent as indexed and would add `semantic_search` on a machine where the checkout is indexed.
  const root = await mkdtemp(path.join(tmpdir(), "capability-inventory-"));
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ["read", "write", "bash"],
    codemode: { mode: "on" },
  });
  let api: ExtensionAPI | undefined;
  let session: AgentSession | undefined;
  // The IDE reads its global and project settings, including `ssh.json`, from the environment
  // and the process directory, not from the session options. Point both at the empty root so a
  // developer's configured SSH targets cannot add tools such as `remote_powershell`.
  const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
  const previousDirectory = process.cwd();
  process.env.PI_CODING_AGENT_DIR = root;
  process.chdir(root);
  try {
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [
        path.join(repository, "src/pi-agent-ide.ts"),
        ...(integration === "herdr"
          ? [path.join(repository, "integrations/herdr/src/index.ts")]
          : []),
        ...(integration === "web-search"
          ? [path.join(repository, "integrations/web-search/index.ts")]
          : []),
      ],
      extensionFactories: [
        (pi) => {
          api = pi;
        },
      ],
    });
    await loader.reload();
    const errors = loader.getExtensions().errors;
    if (errors.length) throw Error(JSON.stringify(errors));
    ({ session } = await createAgentSession({
      cwd: root,
      agentDir: root,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(root),
      ...(integration === "av" ? { model: mediaRouteModel } : {}),
    }));
    await session.bindExtensions({});
    if (!api) throw Error("Inventory observer did not load");
    return {
      pi: runtime.version,
      tools: api
        .getAllTools()
        .filter((tool) =>
          integration === "herdr"
            ? ["park", "replicate", "restore", "subagent", "tame", "wait_for_agents"].includes(
                tool.name,
              )
            : integration === "web-search"
              ? ["web_search", "image_search", "wait_for_web_searches"].includes(tool.name)
              : integration === "av"
                ? tool.namespace?.name === "ide_media"
                : tool.namespace?.name.startsWith("ide_") && tool.exposure !== "hidden",
        )
        .map((tool) => ({
          name: tool.name,
          namespace: tool.namespace?.name ?? "",
          exposure: tool.exposure,
          parameters: schemaShape(tool.parameters),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  } finally {
    process.chdir(previousDirectory);
    if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
    if (session) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
    await rm(root, { recursive: true, force: true });
  }
}
