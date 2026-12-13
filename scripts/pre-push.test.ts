import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { filesForPush } from "./pre-push.ts";

const zero = "0".repeat(40);

test("branch updates cover the PR diff and remote update and require the checked-out clean commit", () => {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "pre-push-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const update = (local: string, remote = zero) =>
    `refs/heads/topic ${local} refs/heads/topic ${remote}\n`;
  try {
    git("init");
    writeFileSync(join(dir, "base"), "base");
    git("add", ".");
    git("commit", "-m", "base");
    git("update-ref", "refs/remotes/origin/develop", git("rev-parse", "HEAD"));
    writeFileSync(join(dir, "old file.ts"), "old");
    git("add", ".");
    git("commit", "-m", "first");
    const old = git("rev-parse", "HEAD");
    unlinkSync(join(dir, "old file.ts"));
    writeFileSync(join(dir, "new file.ts"), "new");
    git("add", "-A");
    git("commit", "-m", "second");
    const head = git("rev-parse", "HEAD");
    process.chdir(dir);
    assert.deepEqual(filesForPush(update(head, old)).sort(), ["new file.ts", "old file.ts"]);
    assert.deepEqual(filesForPush(update(head)).sort(), ["new file.ts"]);
    assert.throws(() => filesForPush(update(old)));
    writeFileSync(join(dir, "untracked.ts"), "untracked");
    assert.throws(() => filesForPush(update(head)));
    assert.deepEqual(filesForPush(update(zero, old)), []);
    unlinkSync(join(dir, "untracked.ts"));
    git("update-ref", "-d", "refs/remotes/origin/develop");
    assert.throws(() => filesForPush(update(head)), /git fetch origin develop/);
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});
