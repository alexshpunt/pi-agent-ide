import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

type Manifest = {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
};
type Integration = { directory: string; manifest: Manifest };
type Check = { args: string[]; lintPaths?: string[] };
type LintDiagnostic = { filename: string; message: string; severity: string };

export const CHECK_THREADS = 4;
const ROOT_TYPECHECK_PATHS = ["src", "packages", "scripts", "benchmarks", "tests"];
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;
const GLOBAL_TYPE_CONFIGURATION =
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig[^/]*\.json)$/;
const PACKAGE_TYPE_CONFIGURATION = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json)$/;
/** Paths that can leave a test file without a runner. */
const TEST_RUNNER_INPUT =
  /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:vitest[^/]*\.config\.[cm]?[jt]s|package\.json)$/;

function readManifest(root: string, directory: string): Manifest {
  return JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8")) as Manifest;
}

function integrations(root: string): Integration[] {
  return readdirSync(path.join(root, "integrations"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `integrations/${entry.name}`)
    .filter((directory) => existsSync(path.join(root, directory, "package.json")))
    .map((directory) => ({ directory, manifest: readManifest(root, directory) }))
    .sort((a, b) => a.directory.localeCompare(b.directory));
}

function dependencies(manifest: Manifest): string[] {
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  });
}

function workspacePackages(root: string): Integration[] {
  const found: Integration[] = [];
  function visit(directory: string): void {
    const absolute = path.join(root, directory);
    if (!existsSync(absolute)) return;
    if (existsSync(path.join(absolute, "package.json"))) {
      found.push({ directory, manifest: readManifest(root, directory) });
    }
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isDirectory() && !["node_modules", "dist", ".git", ".tmp"].includes(entry.name)) {
        visit(`${directory}/${entry.name}`);
      }
    }
  }
  for (const directory of [
    "packages",
    "integrations",
    "src/extensions",
    "src/plugins",
    "tests/integration/support",
  ])
    visit(directory);
  return found;
}

function affectedPackageNames(packages: Integration[], affectedNames: Set<string>): Set<string> {
  let changed = true;
  while (changed) {
    changed = false;
    for (const { manifest } of packages) {
      if (
        !affectedNames.has(manifest.name) &&
        dependencies(manifest).some((name) => affectedNames.has(name))
      ) {
        affectedNames.add(manifest.name);
        changed = true;
      }
    }
  }
  return affectedNames;
}

/** Plan the same lint and package typechecks used by the repository for the changed paths. */
export function planChecks(paths: string[], root = process.cwd()): Check[] {
  if (paths.length === 0) return [];
  const packages = integrations(root);
  const workspace = workspacePackages(root);
  const rootManifest = readManifest(root, ".");
  const lintPaths = paths.filter(
    (name) => SOURCE_EXTENSION.test(name) && existsSync(path.join(root, name)),
  );
  const typePaths = paths.filter(
    (name) => SOURCE_EXTENSION.test(name) || PACKAGE_TYPE_CONFIGURATION.test(name),
  );
  const globalChange = paths.some((name) => GLOBAL_TYPE_CONFIGURATION.test(name));
  const rootChange =
    globalChange ||
    typePaths.some((name) =>
      ROOT_TYPECHECK_PATHS.some((directory) => name.startsWith(`${directory}/`)),
    );
  const affectsRootExports =
    globalChange ||
    typePaths.some((name) => name.startsWith("src/") || name.startsWith("packages/"));
  const affectedNames = new Set(affectsRootExports ? [rootManifest.name] : []);

  for (const { directory, manifest } of workspace) {
    if (globalChange || typePaths.some((name) => name.startsWith(`${directory}/`))) {
      affectedNames.add(manifest.name);
    }
  }
  affectedPackageNames(workspace, affectedNames);

  const commands: Check[] = [];
  if (paths.some((name) => TEST_RUNNER_INPUT.test(name))) {
    commands.push({ args: ["run", "check:test-runners"] });
  }
  if (lintPaths.length > 0) {
    // Explicit file arguments can change Oxlint's type-aware results.
    commands.push({
      args: [
        "exec",
        "oxlint",
        `--threads=${CHECK_THREADS}`,
        "--deny-warnings",
        "--format=json",
        ".",
      ],
      lintPaths,
    });
  }
  if (rootChange) {
    commands.push({
      args: [
        "exec",
        "oxlint",
        `--threads=${CHECK_THREADS}`,
        "-A",
        "all",
        "--type-aware",
        "--type-check",
        ...ROOT_TYPECHECK_PATHS,
      ],
    });
  }
  for (const { directory, manifest } of packages) {
    if (affectedNames.has(manifest.name) && manifest.scripts?.typecheck) {
      commands.push({ args: ["--filter", `./${directory}`, "run", "typecheck"] });
    }
  }
  return commands;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function parseLintDiagnostics(output: string): LintDiagnostic[] {
  const parsed: unknown = JSON.parse(output);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("diagnostics" in parsed) ||
    !Array.isArray(parsed.diagnostics)
  ) {
    throw new Error("Invalid oxlint JSON output");
  }
  return parsed.diagnostics.map((item: unknown) => {
    if (
      typeof item !== "object" ||
      item === null ||
      !("filename" in item) ||
      typeof item.filename !== "string" ||
      !("message" in item) ||
      typeof item.message !== "string" ||
      !("severity" in item) ||
      typeof item.severity !== "string"
    ) {
      throw new Error("Invalid oxlint diagnostic");
    }
    return item as LintDiagnostic;
  });
}

function runLint(args: string[], lintPaths: string[], command: string): void {
  const result = spawnSync("pnpm", args, {
    encoding: "utf8",
    stdio: ["inherit", "pipe", "inherit"],
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Could not run ${command}`, { cause: result.error });
  if (result.status !== 0 && result.status !== 1)
    throw new Error(`Check failed. Rerun: ${command}`);
  const diagnostics = parseLintDiagnostics(result.stdout);
  if (result.status === 1 && diagnostics.length === 0)
    throw new Error(`Check failed. Rerun: ${command}`);
  const changed = new Set(lintPaths.map((name) => path.resolve(name)));
  const relevant = diagnostics.filter((diagnostic) =>
    changed.has(path.resolve(diagnostic.filename)),
  );
  if (relevant.length > 0) {
    console.error(JSON.stringify({ diagnostics: relevant }, null, 2));
    throw new Error(`Check failed. Rerun: ${command}`);
  }
}

/** Run changed-file lint and affected package typechecks; throw when any check fails. */
export function runChecks(paths: string[]): void {
  for (const { args, lintPaths } of planChecks(paths)) {
    const command = ["pnpm", ...args].map(quote).join(" ");
    console.error(`pre-push: ${command}`);
    if (lintPaths) {
      runLint(args, lintPaths, command);
      continue;
    }
    const result = spawnSync("pnpm", args, { stdio: "inherit" });
    if (result.error) throw new Error(`Could not run ${command}`, { cause: result.error });
    if (result.status !== 0) throw new Error(`Check failed. Rerun: ${command}`);
  }
}
