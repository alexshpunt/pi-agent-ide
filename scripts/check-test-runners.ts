// Fails when a test file is matched by no Vitest config and no `node --test` script, so that
// nothing would ever run it. The coverage comes from those configs and scripts themselves.
import { globSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";

import { createVitest } from "vitest/node";

const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const VITEST_CONFIG = /^vitest(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/u;

const root = realpathSync(process.argv[2] ?? process.cwd());

/** Every file of the repository, without dependencies, build output and dot directories. */
function repositoryFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (!entry.isDirectory()) return [file];
    const skipped =
      entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist";
    return skipped ? [] : repositoryFiles(file);
  });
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

/** Files named by the `node --test` commands among the scripts of one package.json. */
function nodeTestFiles(manifest: string): string[] {
  const { scripts = {} } = JSON.parse(readFileSync(manifest, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const directory = path.dirname(manifest);
  return Object.values(scripts)
    .flatMap((script) => script.split(/&&|\|\||;/u))
    .flatMap((command) => {
      const [program, ...words] = (command.match(/"[^"]*"|'[^']*'|\S+/gu) ?? []).map((word) =>
        word.replace(/^(["'])(.*)\1$/u, "$2"),
      );
      if (program !== "node" || !words.includes("--test")) return [];
      return words
        .filter((word) => !word.startsWith("-"))
        .flatMap((pattern) => globSync(pattern, { cwd: directory }))
        .map((file) => path.resolve(directory, file));
    });
}

const files = repositoryFiles(root);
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
