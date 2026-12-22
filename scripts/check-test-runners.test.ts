import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";

const script = fileURLToPath(new URL("check-test-runners.ts", import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), "check-test-runners-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function file(name: string, contents = "") {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function check() {
  return spawnSync(process.execPath, ["--experimental-strip-types", script], {
    encoding: "utf8",
    cwd: root,
  });
}

test("names each test file that no Vitest config and no node --test script runs", () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  file(".gitignore", "node_modules/\n");
  file(
    "package.json",
    JSON.stringify({ scripts: { "test:node": 'echo start && node --test "node/**/*.test.ts"' } }),
  );
  file(
    "vitest.config.mjs",
    'export default { test: { include: ["unit/**/*.test.ts"], exclude: ["**/integration/**"] } };\n',
  );
  file(
    "packages/leaf/vitest.config.mjs",
    'export default { test: { include: ["tests/**/*.test.ts"] } };\n',
  );
  file("unit/listed.test.ts");
  file("node/listed.test.ts");
  file("packages/leaf/tests/listed.test.ts");
  file("node_modules/dependency/ignored.test.ts");

  const covered = check();
  expect(covered.status, covered.stderr).toBe(0);

  file("unit/integration/excluded.test.ts");
  file("loose/orphan.spec.mjs");

  const orphaned = check();
  expect(orphaned.status).toBe(1);
  expect(orphaned.stderr).toContain("unit/integration/excluded.test.ts");
  expect(orphaned.stderr).toContain("loose/orphan.spec.mjs");
  expect(orphaned.stderr).not.toContain("listed.test.ts");
  expect(orphaned.stderr).not.toContain("ignored.test.ts");
});
