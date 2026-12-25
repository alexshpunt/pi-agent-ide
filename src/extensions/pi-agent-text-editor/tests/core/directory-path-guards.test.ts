import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { localFileTransferAccess as files } from "#src/api/native-files.ts";
import type { TextMutationPathPlanResource } from "#src/api/mutation-guard.ts";
import {
  guardDirectoryTransfer,
  type DirectoryTransferPlan,
} from "#src/core/file-operation-guards.ts";

for (const operation of ["copy", "move"] as const) {
  test(`${operation} path-only guards see the same participants and preflight reads as content guards`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "path-guard-"));
    try {
      const source = path.join(cwd, "source"),
        target = path.join(cwd, "target");
      await mkdir(source);
      await mkdir(target);
      await writeFile(path.join(source, "a"), "source");
      await writeFile(path.join(source, "b"), Buffer.from([255, 0]));
      await writeFile(path.join(target, "a"), "previous");
      await writeFile(path.join(target, "old"), "only target");
      await symlink("a", path.join(source, "link"));
      const plan: DirectoryTransferPlan = {
        operation,
        source: { path: source, cwd, files },
        target: { path: target, cwd, files },
        sourceSnapshot: await files.snapshot(source),
        targetSnapshot: await files.snapshot(target),
        caseRename: false,
      };
      const reads: string[] = [];
      const read = async (source: string) => {
        reads.push(source);
        return { source, bytes: await readFile(source) };
      };
      let expected: readonly TextMutationPathPlanResource[] = [];
      await guardDirectoryTransfer(plan, { cwd }, read, [
        {
          id: "full",
          guard: (plan) => {
            expected = plan.resources.map(({ source, existed, deleted }) => ({
              source,
              existed,
              deleted,
            }));
            return { kind: "accepted" };
          },
        },
      ]);
      const fullReads = reads.splice(0);
      let actual: readonly TextMutationPathPlanResource[] = [];
      await guardDirectoryTransfer(plan, { cwd }, read, [
        {
          id: "paths",
          guard: () => {
            throw new Error("full guard should not run");
          },
          directoryGuard: (plan) => {
            actual = plan.resources;
            return { kind: "accepted" };
          },
        },
      ]);
      expect(actual).toEqual(expected);
      expect(reads).toEqual(fullReads);
      expect(
        actual.every(
          (resource) => Object.keys(resource).sort().join(",") === "deleted,existed,source",
        ),
      ).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test("mixed guards receive the full content plan in registration order", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "mixed-guard-"));
  try {
    const source = path.join(cwd, "source"),
      target = path.join(cwd, "target");
    await mkdir(source);
    await writeFile(path.join(source, "a"), "source contents");
    const plan: DirectoryTransferPlan = {
      operation: "copy",
      source: { path: source, cwd, files },
      target: { path: target, cwd, files },
      sourceSnapshot: await files.snapshot(source),
      targetSnapshot: await files.snapshot(target),
      caseRename: false,
    };
    const events: string[] = [];
    await guardDirectoryTransfer(
      plan,
      { cwd },
      async (source) => ({ source, bytes: await readFile(source) }),
      [
        {
          id: "paths",
          guard: () => {
            events.push("paths");
            return { kind: "accepted" };
          },
          directoryGuard: () => {
            throw new Error("must use full plan");
          },
        },
        {
          id: "content",
          guard: (plan) => {
            events.push(plan.resources[0]?.after.content ?? "");
            return { kind: "accepted" };
          },
        },
      ],
    );
    expect(events).toEqual(["paths", "source contents"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("path-only preflight propagates read errors and cancellation before invoking policy", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "path-guard-error-"));
  try {
    const source = path.join(cwd, "source"),
      target = path.join(cwd, "target");
    await mkdir(source);
    await writeFile(path.join(source, "a"), "contents");
    const plan: DirectoryTransferPlan = {
      operation: "copy",
      source: { path: source, cwd, files },
      target: { path: target, cwd, files },
      sourceSnapshot: await files.snapshot(source),
      targetSnapshot: await files.snapshot(target),
      caseRename: false,
    };
    let called = false;
    const guard = {
      id: "paths",
      guard: () => ({ kind: "accepted" as const }),
      directoryGuard: () => {
        called = true;
        return { kind: "accepted" as const };
      },
    };
    const failure = Object.assign(new Error("fixture"), { code: "EACCES" });
    await expect(
      guardDirectoryTransfer(
        plan,
        { cwd },
        async () => {
          throw failure;
        },
        [guard],
      ),
    ).rejects.toBe(failure);
    const controller = new AbortController();
    controller.abort();
    await expect(
      guardDirectoryTransfer(
        plan,
        { cwd, signal: controller.signal },
        async (source) => ({ source, bytes: await readFile(source) }),
        [guard],
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(called).toBe(false);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
