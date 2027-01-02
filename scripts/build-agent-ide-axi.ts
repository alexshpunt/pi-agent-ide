#!/usr/bin/env node

/**
 * Builds the library `agent-ide-axi` as the npm package `@alexshpunt/agent-ide`, a program that needs
 * nothing from this repository.
 * Usage: build-agent-ide-axi.ts [folder]
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build, type BuildOptions, type Plugin } from "esbuild";

import { findRepositoryRoot } from "#scripts/repository-root.ts";

/** Packages with binaries or WebAssembly, and packages that a shipped source file loads by name. */
const INSTALLED_PACKAGES = [
  "@ast-grep/cli",
  "@earendil-works/pi-codemode",
  "@silvia-odwyer/photon-node",
  "@vscode/ripgrep",
  "@xterm/headless",
  "cross-spawn",
  "jiti",
  "node-pty",
  "playwright-core",
  "vscode-jsonrpc",
  "vscode-uri",
];

interface Manifest {
  readonly version: string;
  readonly dependencies?: Record<string, string>;
}

const root = findRepositoryRoot(import.meta.url);
const packages = path.join(root, "packages");
const library = path.join(packages, "agent-ide-axi");
const target = path.resolve(process.argv[2] ?? path.join(root, ".agents/tmp/agent-ide-axi"));
const dist = path.join(target, "dist");

rmSync(target, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// The code finds these files relative to its own source file.
const resources = globSync("*/src/**/*.{py,mjs,json}", { cwd: packages })
  .filter((file) => !/[/\\](?:tests?|fixtures)[/\\]/u.test(file))
  .toSorted();
for (const file of resources) {
  const copy = path.join(target, "resources", file);
  mkdirSync(path.dirname(copy), { recursive: true });
  copyFileSync(path.join(packages, file), copy);
}
cpSync(path.join(root, "docs/agent-guides"), path.join(target, "docs/agent-guides"), {
  recursive: true,
});
copyFileSync(path.join(root, "LICENSE"), path.join(target, "LICENSE"));
copyFileSync(path.join(library, "README.md"), path.join(target, "README.md"));
writeJson("package.json", programManifest());
writeJson(".claude-plugin/plugin.json", claudePluginManifest());

const background = await bundle("chat-process", "src/codemode/process/main.ts");
// A program talks only to a background process of its own version.
const version = createHash("sha256");
for (const file of [
  ...background,
  ...resources.map((file) => path.join("resources", file)),
  "package.json",
])
  version.update(readFileSync(path.join(target, file)));
const programBuild = {
  AGENT_IDE_AXI_BUILD: JSON.stringify(version.digest("hex").slice(0, 16)),
};
await bundle("main", "src/program/main.ts", programBuild);
await bundle("opencode", "src/opencode/plugin.ts", programBuild);
chmodSync(path.join(dist, "main.js"), 0o755);
process.stdout.write(`${target}\n`);

/** Compiles one program and gives its files, relative to the package. */
async function bundle(
  name: string,
  source: string,
  define: BuildOptions["define"] = {},
): Promise<string[]> {
  const { metafile } = await build({
    absWorkingDir: target,
    entryPoints: { [name]: path.join(library, source) },
    outdir: dist,
    chunkNames: "chunk-[hash]",
    bundle: true,
    splitting: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    keepNames: true,
    metafile: true,
    define,
    // linkedom uses canvas only when it is installed.
    external: [...INSTALLED_PACKAGES, "canvas"],
    // CommonJS packages in the bundle load the modules of Node with it.
    banner: {
      js: 'import { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);',
    },
    plugins: [sourceFiles()],
  });
  return Object.keys(metafile.outputs).toSorted();
}

function sourceFiles(): Plugin {
  return {
    name: "source-files",
    setup(builder) {
      // These modules export the source text of functions that run elsewhere, such as in a worker.
      // A compiled function calls helpers of esbuild that do not exist there.
      builder.onLoad({ filter: /\.build-time\.ts$/ }, async ({ path: file }) => {
        const values = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
        return {
          contents: Object.entries(values)
            .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
            .join("\n"),
          loader: "ts",
        };
      });
      builder.onLoad({ filter: /\.ts$/ }, ({ path: file }) => {
        // These modules look for the other programs of the package, which are next to them.
        if (
          !file.startsWith(packages) ||
          file.startsWith(path.join(library, "src/program")) ||
          file.startsWith(path.join(library, "src/opencode"))
        )
          return undefined;
        const contents = readFileSync(file, "utf8");
        if (!contents.includes("import.meta.url")) return undefined;
        const shipped = path.join(target, "resources", path.relative(packages, file));
        const url = JSON.stringify(path.relative(dist, shipped).split(path.sep).join("/"));
        return {
          contents: contents.replaceAll("import.meta.url", `new URL(${url}, import.meta.url).href`),
          loader: "ts",
        };
      });
    },
  };
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
  writeFileSync(path.join(target, file), `${JSON.stringify(value, undefined, 2)}\n`);
}

/** The package is also a plugin for Claude Code. Claude Code updates it when this version changes. */
function claudePluginManifest(): Record<string, unknown> {
  const { version, author, homepage, license } = programManifest();
  const plugin = JSON.parse(
    readFileSync(path.join(library, "claude-plugin.json"), "utf8"),
  ) as object;
  return { ...plugin, version, author: { name: author }, homepage, license };
}

function programManifest(): Record<string, unknown> {
  const manifest = readManifest(library);
  const ranges = new Map(
    globSync("*/package.json", { cwd: packages }).flatMap((file) =>
      Object.entries(readManifest(path.join(packages, path.dirname(file))).dependencies ?? {}),
    ),
  );
  return {
    name: "@alexshpunt/agent-ide",
    version: manifest.version,
    description: "An IDE for coding agents as an MCP server: files, commands and language servers",
    keywords: ["mcp", "mcp-server", "coding-agent", "claude-code", "codex", "opencode", "lsp"],
    homepage: "https://github.com/alexshpunt/agent-ide/tree/main/packages/agent-ide-axi#readme",
    bugs: { url: "https://github.com/alexshpunt/agent-ide/issues" },
    repository: {
      type: "git",
      url: "git+https://github.com/alexshpunt/agent-ide.git",
      directory: "packages/agent-ide-axi",
    },
    author: "Aleksandr Shpuntenko",
    license: "MIT",
    type: "module",
    exports: {
      ".": "./dist/opencode.js",
      "./server": "./dist/opencode.js",
      "./package.json": "./package.json",
    },
    bin: { "agent-ide": "dist/main.js" },
    engines: { node: ">=22" },
    dependencies: Object.fromEntries(
      INSTALLED_PACKAGES.map((name) => {
        const range = ranges.get(name);
        if (range === undefined) throw new Error(`No package of the workspace needs ${name}`);
        return [name, range];
      }),
    ),
  };
}

function readManifest(directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as Manifest;
}
