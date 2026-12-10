/// <reference types="node" />
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readLinearUsage, recordLinearUsage, reserveLinearUsageProbe } from "#axi/usage-log.ts";

const now = 2_000_000_000_000;
const hour = 60 * 60 * 1000;
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "linear-usage-"));
}

void test("independent processes share observations and reserve one quota probe", async () => {
  const directory = scratch();
  try {
    const source = import.meta.resolve("#axi/usage-log.ts");
    const script = `import { recordLinearUsage, reserveLinearUsageProbe } from ${JSON.stringify(source)};
      const directory = process.argv[1];
      recordLinearUsage({ directory, identity: 'viewer', source: 'worker', path: 'mcp' });
      console.log(await reserveLinearUsageProbe({ directory, identity: 'viewer' }) ? 'reserved' : 'skipped');`;
    const processes = Array.from({ length: 8 }, () => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, directory], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let errors = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
      child.stderr.setEncoding("utf8").on("data", (text: string) => (errors += text));
      return once(child, "close").then(([code]) => {
        assert.equal(code, 0, errors);
        return output.trim();
      });
    });
    const results = await Promise.all(processes);
    assert.equal(results.filter((result) => result === "reserved").length, 1);
    // Contended best-effort writes may be dropped when a short-lived process exits.
    const calls = readLinearUsage({ directory }).entries[0]?.lastHour.calls ?? 0;
    assert.ok(calls > 0 && calls <= processes.length);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("reports rolling observed calls and complexity separately by identity and path", () => {
  const directory = scratch();
  try {
    const record = (input: Partial<Parameters<typeof recordLinearUsage>[0]> = {}) =>
      recordLinearUsage({
        directory,
        now,
        source: "native",
        path: "graphql",
        identity: "viewer-a",
        ...input,
      });
    record({
      now: now - 2 * hour,
      headers: new Headers({
        "X-Complexity": "17",
        "X-RateLimit-Requests-Limit": "100",
        "X-RateLimit-Requests-Remaining": "75",
        authorization: "secret-token",
      }),
    });
    record({
      headers: new Headers({ "X-Complexity": "5", "X-RateLimit-Requests-Remaining": "60" }),
    });
    record({ headers: new Headers({ "X-Complexity": "invalid" }) });
    record({ identity: "viewer-b", headers: new Headers({ "X-Complexity": "0" }) });
    record({
      path: "mcp",
      source: "mcp",
      tool: "get_issue",
      headers: new Headers({ "X-Complexity": "99", "X-RateLimit-Requests-Remaining": "1" }),
    });
    record({ identity: undefined, path: "mcp", source: "mcp", tool: "get_issue" });
    record({ now: now - 25 * hour });
    const report = readLinearUsage({ directory, now });
    assert.equal(report.truncated, false);
    assert.equal(report.entries.length, 4);
    const nativeA = report.entries.find(
      (entry) => entry.path === "graphql" && entry.lastDay.calls === 3,
    );
    assert.ok(nativeA);
    assert.deepEqual(nativeA.lastDay, { calls: 3, complexity: 22, unknownComplexity: 1 });
    assert.deepEqual(nativeA.lastHour, { calls: 2, complexity: 5, unknownComplexity: 1 });
    const mcpA = report.entries.find(
      (entry) => entry.path === "mcp" && entry.identity === nativeA.identity,
    );
    assert.ok(mcpA);
    assert.equal(mcpA.tool, "get_issue");
    assert.deepEqual(mcpA.lastHour, { calls: 1, complexity: null, unknownComplexity: 1 });
    assert.ok(report.entries.some((entry) => entry.identity === "unknown"));
    assert.equal(report.budgets.length, 1);
    assert.deepEqual(report.budgets[0].quota, { "requests-remaining": 60, "requests-limit": 100 });
    const bytes = readFileSync(join(directory, "usage.sqlite"));
    assert.equal(bytes.includes("secret-token"), false);
    assert.equal(bytes.includes("viewer-a"), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("reports observed bucket deficits without attributing remote spend", () => {
  const directory = scratch();
  try {
    recordLinearUsage({
      directory,
      now: now - 1,
      identity: "viewer",
      source: "native",
      path: "graphql",
      headers: new Headers({
        "X-RateLimit-Requests-Limit": "100",
        "X-RateLimit-Requests-Remaining": "75",
        "X-RateLimit-Complexity-Limit": "1000",
        "X-RateLimit-Complexity-Remaining": "800",
      }),
    });
    recordLinearUsage({
      directory,
      now,
      identity: "viewer",
      source: "native",
      path: "graphql",
      headers: new Headers({ "X-RateLimit-Requests-Remaining": "60" }),
    });
    const budget = readLinearUsage({ directory, now }).budgets[0];
    assert.deepEqual(budget.deficit, {
      requests: { value: 25, observedAt: now - 1 },
      complexity: { value: 200, observedAt: now - 1 },
    });
    assert.equal(budget.unattributed, null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("a reservation made with a later timestamp prevents an earlier concurrent attempt", async () => {
  const directory = scratch();
  try {
    assert.equal(
      await reserveLinearUsageProbe({ directory, identity: "viewer", now: now + 1 }),
      true,
    );
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "viewer", now }), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("reserves at most one probe until the interval expires or quota is fresh", async () => {
  const directory = scratch();
  try {
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "a", now }), true);
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "a", now: now + 1 }), false);
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "b", now }), true);
    assert.equal(
      await reserveLinearUsageProbe({ directory, identity: "a", now: now + 20 * 60_000 + 1 }),
      true,
    );
    recordLinearUsage({
      directory,
      identity: "c",
      source: "native",
      path: "graphql",
      now,
      headers: new Headers({ "X-RateLimit-Requests-Remaining": "3" }),
    });
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "c", now: now + 1 }), false);
    recordLinearUsage({
      directory,
      identity: "d",
      source: "mcp",
      path: "mcp",
      now,
      headers: new Headers({ "X-RateLimit-Requests-Remaining": "3" }),
    });
    assert.equal(await reserveLinearUsageProbe({ directory, identity: "d", now: now + 1 }), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("locked storage drops a record promptly and reports it after the next successful write", () => {
  const directory = scratch();
  try {
    recordLinearUsage({ directory, source: "native", path: "mcp" });
    const before = readLinearUsage({ directory }).droppedRecords;
    const lock = new DatabaseSync(join(directory, "usage.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    try {
      const start = performance.now();
      recordLinearUsage({ directory, source: "native", path: "mcp" });
      assert.ok(performance.now() - start < 1000);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    recordLinearUsage({ directory, source: "native", path: "mcp" });
    assert.equal(readLinearUsage({ directory }).droppedRecords, before + 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void test("missing and unavailable storage do not affect a Linear operation", async () => {
  const directory = scratch();
  try {
    assert.deepEqual(readLinearUsage({ directory, now }), {
      entries: [],
      budgets: [],
      truncated: false,
      droppedRecords: 0,
    });
    const file = join(directory, "file");
    writeFileSync(file, "not a directory");
    assert.doesNotThrow(() =>
      recordLinearUsage({ directory: file, identity: "a", source: "native", path: "graphql" }),
    );
    assert.equal(await reserveLinearUsageProbe({ directory: file, identity: "a" }), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
