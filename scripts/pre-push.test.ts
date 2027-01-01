import { inflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { checkPush, filesForPush } from "./pre-push.ts";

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
}, 30_000);
test("the gate binds the remote run to the pushed revision and refuses failures and stale results", () => {
  const previous = process.cwd();
  const previousHome = process.env.HOME;
  const previousMode = process.env.PRE_PUSH_FAKE_MODE;
  const previousPath = process.env.PATH;
  const previousReceipt = process.env.PRE_PUSH_LOCAL_RECEIPT;
  const previousCapacity = process.env.PRE_PUSH_FAKE_CAPACITY;
  const home = mkdtempSync(join(tmpdir(), "pre-push-home-"));
  const dir = mkdtempSync(join(tmpdir(), "pre-push-repo-"));
  const receipt = join(home, "receipt.json");
  const runner = join(home, "dev/native-runner/scripts");
  mkdirSync(runner, { recursive: true });
  writeFileSync(
    join(runner, "route-check.mjs"),
    `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(args));
    if (process.env.PRE_PUSH_FAKE_MODE === 'stale') writeFileSync('new file.ts', 'changed during check');
    if (process.env.PRE_PUSH_FAKE_MODE === 'fail') process.exit(1);
  `,
  );
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
  try {
    git("init");
    writeFileSync(join(dir, "base"), "base");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture" }));
    mkdirSync(join(dir, "integrations"));
    git("add", ".");
    git("commit", "-m", "base");
    git("update-ref", "refs/remotes/origin/develop", git("rev-parse", "HEAD"));
    writeFileSync(join(dir, "new file.ts"), "fixture");
    git("add", ".");
    git("commit", "-m", "change");
    const head = git("rev-parse", "HEAD");
    const update = `refs/heads/topic ${head} refs/heads/topic ${zero}\n`;
    process.env.HOME = home;
    process.chdir(dir);
    assert.equal(checkPush(`refs/heads/topic ${zero} refs/heads/topic ${head}\n`), undefined);
    assert.equal(existsSync(receipt), false);
    assert.equal(checkPush(update, "WorkLaptop", false), head);
    const args = JSON.parse(readFileSync(receipt, "utf8")) as string[];
    assert.equal(args[args.indexOf("--revision") + 1], head);
    assert.deepEqual(
      JSON.parse(inflateSync(Buffer.from(args.at(-1) ?? "", "base64url")).toString()),
      ["new file.ts"],
    );
    process.env.PRE_PUSH_FAKE_MODE = "fail";
    assert.throws(() => checkPush(update, "WorkLaptop", false));
    process.env.PRE_PUSH_FAKE_MODE = "stale";
    assert.throws(() => checkPush(update, "WorkLaptop", false));
    unlinkSync(join(runner, "route-check.mjs"));
    git("restore", "new file.ts");
    assert.throws(() => checkPush(update, "WorkLaptop", false, () => {}));
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pnpm"),
      '#!/bin/sh\nprintf "checked" > "$PRE_PUSH_LOCAL_RECEIPT"\nif [ "$PRE_PUSH_FAKE_MODE" = fail ]; then exit 42; fi\nprintf \'{"diagnostics":[]}\'\n',
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    process.env.PRE_PUSH_LOCAL_RECEIPT = join(home, "local-receipt");
    process.env.PRE_PUSH_FAKE_MODE = "pass";
    assert.equal(checkPush(update, "Worker", false), head);
    assert.equal(readFileSync(process.env.PRE_PUSH_LOCAL_RECEIPT, "utf8"), "checked");
    unlinkSync(process.env.PRE_PUSH_LOCAL_RECEIPT);
    assert.equal(checkPush(update, "WorkLaptop", true), head);
    assert.equal(readFileSync(process.env.PRE_PUSH_LOCAL_RECEIPT, "utf8"), "checked");
    process.env.PRE_PUSH_FAKE_MODE = "fail";
    assert.throws(() => checkPush(update, "Worker", false));
    writeFileSync(
      join(runner, "route-check.mjs"),
      `
      import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(receipt)}, 'attempt\\n');
      if (process.env.PRE_PUSH_FAKE_MODE === 'remote-fail') {
        console.log('worker: job finished; CI remains the merge gate');
        console.log('check exit code: 70');
        process.exit(70);
      }
      console.log('worker: cancelled job receipt recorded; runner cleanup ran for its kit and scratch (inspect log for failures)');
      console.log('worker waiting-for-queue');
      console.log('check exit code: 70');
      process.exit(70);
      `,
    );
    writeFileSync(
      join(runner, "capacity.mjs"),
      `console.log(JSON.stringify({ laptop: { state: process.env.PRE_PUSH_FAKE_CAPACITY } }));`,
    );
    writeFileSync(receipt, "");
    unlinkSync(process.env.PRE_PUSH_LOCAL_RECEIPT);
    process.env.PRE_PUSH_FAKE_MODE = "pass";
    process.env.PRE_PUSH_FAKE_CAPACITY = "ok";
    const waits: number[] = [];
    process.env.PRE_PUSH_FAKE_MODE = "remote-fail";
    assert.throws(() => checkPush(update, "WorkLaptop", false, () => {}));
    assert.equal(existsSync(process.env.PRE_PUSH_LOCAL_RECEIPT), false);
    process.env.PRE_PUSH_FAKE_MODE = "pass";
    writeFileSync(receipt, "");
    assert.equal(
      checkPush(update, "WorkLaptop", false, (ms) => waits.push(ms)),
      head,
    );
    assert.deepEqual(waits, [30_000]);
    assert.equal(readFileSync(receipt, "utf8"), "attempt\nattempt\n");
    assert.equal(readFileSync(process.env.PRE_PUSH_LOCAL_RECEIPT, "utf8"), "checked");
    unlinkSync(process.env.PRE_PUSH_LOCAL_RECEIPT);
    process.env.PRE_PUSH_FAKE_CAPACITY = "busy";
    assert.throws(() => checkPush(update, "WorkLaptop", false, () => {}));
    assert.equal(existsSync(process.env.PRE_PUSH_LOCAL_RECEIPT), false);
    process.env.PRE_PUSH_FAKE_CAPACITY = "ok";
    assert.throws(() =>
      checkPush(update, "WorkLaptop", false, () => writeFileSync("new file.ts", "stale")),
    );
    assert.equal(existsSync(process.env.PRE_PUSH_LOCAL_RECEIPT), false);
  } finally {
    process.chdir(previous);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousMode === undefined) delete process.env.PRE_PUSH_FAKE_MODE;
    else process.env.PRE_PUSH_FAKE_MODE = previousMode;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousReceipt === undefined) delete process.env.PRE_PUSH_LOCAL_RECEIPT;
    else process.env.PRE_PUSH_LOCAL_RECEIPT = previousReceipt;
    if (previousCapacity === undefined) delete process.env.PRE_PUSH_FAKE_CAPACITY;
    else process.env.PRE_PUSH_FAKE_CAPACITY = previousCapacity;
    rmSync(home, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
