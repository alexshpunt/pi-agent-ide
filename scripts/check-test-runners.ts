// Fails when a test file is matched by no Vitest config and no `node --test` script, so that
// nothing would ever run it. The coverage comes from those configs and scripts themselves.
import { globSync, readFileSync } from "node:fs";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";
import { createVitest } from "vitest/node";

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const VITEST_CONFIG = /^vitest(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/u;
const DEPENDENCIES_AND_BUILD_OUTPUT = ["**/node_modules", "**/dist"];
const manifestSchema = Type.Object({
  scripts: Type.Optional(Type.Record(Type.String(), Type.String())),
});

const root = process.cwd();

/** Every path of the repository, without dependencies, build output and dot directories. */
function repositoryFiles(): string[] {
  // Git cannot list them: the pre-push check runs on a copy of the sources without `.git`.
  // Glob itself skips dot directories.
  return globSync("**/*", { cwd: root, exclude: DEPENDENCIES_AND_BUILD_OUTPUT }).map((file) =>
    path.resolve(root, file),
  );
}

async function vitestFiles(config: string): Promise<string[]> {
  const vitest = await createVitest("test", { config, root: path.dirname(config), watch: false });
  try {
    const specifications = await vitest.globTestSpecifications();
    return specifications.map((specification) => path.resolve(specification.moduleId));
  } finally {
    await vitest.close();
  }
}

/** The words of one shell command, without the quotes around them. */
function commandWords(command: string): string[] {
  const words = command.match(/"[^"]*"|'[^']*'|\S+/gu) ?? [];
  return words.map((word) => word.replace(/^(["'])(.*)\1$/u, "$2"));
}

/** Files named by the `node --test` commands among the scripts of one package.json. */
function nodeTestFiles(manifest: string): string[] {
  const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (!Value.Check(manifestSchema, parsed)) throw new Error(`Invalid scripts in ${manifest}`);
  const { scripts = {} } = parsed;
  const directory = path.dirname(manifest);
  return Object.values(scripts)
    .flatMap((script) => script.split(/&&|\|\||;/u))
    .flatMap((command) => {
      const [program, ...words] = commandWords(command);
      if (program !== "node" || !words.includes("--test")) return [];
      return words
        .filter((word) => !word.startsWith("-"))
        .flatMap((pattern) => globSync(pattern, { cwd: directory }))
        .map((file) => path.resolve(directory, file));
    });
}

const files = repositoryFiles();
const covered = new Set(
  files.filter((file) => path.basename(file) === "package.json").flatMap(nodeTestFiles),
);
// One at a time: a config may change the working directory or the environment while it loads.
for (const config of files.filter((file) => VITEST_CONFIG.test(path.basename(file)))) {
  for (const file of await vitestFiles(config)) covered.add(file);
}

const testFiles = files.filter((file) => TEST_FILE.test(file));
const orphans = testFiles
  .filter((file) => !covered.has(file))
  .map((file) => path.relative(root, file))
  .sort();

if (orphans.length > 0) {
  process.stderr.write(
    `No Vitest config and no \`node --test\` script runs these test files:\n${orphans.map((file) => `  ${file}`).join("\n")}\nInclude each in one of them.\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`Checked ${testFiles.length} test files: each one has a test runner.\n`);
}
