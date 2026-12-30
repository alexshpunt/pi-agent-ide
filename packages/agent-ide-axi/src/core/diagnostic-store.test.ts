import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { requiredValue } from "pi-agent-invariant";
import { afterEach, expect, test, vi } from "vitest";
import { DiagnosticStore } from "./diagnostic-store.ts";
import type {
  IdeDiagnosticContext,
  IdeDiagnosticReport,
  IdeDiagnosticSource,
} from "#src/api/plugin-protocol.ts";

test("owned diagnostic snapshots retain URI identity and refuse unclaimed resources", async () => {
  const source = "ssh://fixture/workspace/note.ts";
  const calls: string[] = [];
  const store = new DiagnosticStore(
    [
      {
        id: "owned",
        async diagnose(file, context) {
          calls.push(file);
          expect(context.content).toBe("café");
          return {
            status: "ready",
            diagnostics: [
              { line: 1, column: 1, severity: "warning", code: "owner", message: "Owner finding" },
            ],
          };
        },
      },
    ],
    {
      readers: [
        {
          id: "fixture",
          readText: (file) => Promise.resolve(file === source ? "café" : undefined),
        },
      ],
    },
  );
  try {
    const snapshot = await store.read(source, { cwd: "/controller", mode: "complete" });
    expect(snapshot.filePath).toBe(source);
    expect(calls).toEqual([source]);
    expect(await store.takeNotifications("/controller")).toMatchObject([{ filePath: source }]);
    await expect(
      store.read("ssh://unknown/workspace/note.ts", { cwd: "/controller" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_SOURCE" });
  } finally {
    store.dispose();
  }
});
const clean: IdeDiagnosticReport = { status: "ready", diagnostics: [] };
const broken: IdeDiagnosticReport = {
  status: "ready",
  diagnostics: [
    { line: 1, column: 1, severity: "error", code: "type", message: "Private diagnostic detail" },
  ],
};
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(sources: IdeDiagnosticSource[], options = {}) {
  const root = path.resolve(".agents/tmp/diagnostic-store-tests");
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, "project-"));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "example.ts");
  await writeFile(file, "A");
  const store = new DiagnosticStore(sources, { readWaitMs: 5, ...options });
  cleanup.push(() => store.dispose());
  return { cwd, file, store };
}

function controlled(id: string) {
  const calls: { context: IdeDiagnosticContext; finish: (report: IdeDiagnosticReport) => void }[] =
    [];
  const source: IdeDiagnosticSource = {
    id,
    diagnose: (_file, context) =>
      new Promise((finish) => {
        calls.push({ context, finish });
      }),
  };
  return { source, calls };
}

test("late findings retain the edit owner and cannot move to a later file revision", async () => {
  const checker = controlled("checker");
  const { store, cwd, file } = await fixture([checker.source]);
  store.schedule(file, "A", { cwd, parentToolCallId: "edit-a" });
  await vi.waitFor(() => expect(checker.calls).toHaveLength(1));
  // A read or a same-text edit cannot relabel work already started for another call.
  await store.read(file, { cwd, mode: "snapshot" });
  store.schedule(file, "A", { cwd, parentToolCallId: "same-text-edit" });
  requiredValue(checker.calls[0]).finish(broken);
  await vi.waitFor(async () => {
    const notifications = await store.takeNotifications(cwd);
    expect(notifications).toMatchObject([{ parentToolCallId: "edit-a" }]);
  });
  await writeFile(file, "B");
  store.schedule(file, "B", { cwd, parentToolCallId: "edit-b" });
  await vi.waitFor(() => expect(checker.calls).toHaveLength(2));
  requiredValue(checker.calls[0]).context.publish({
    ...broken,
    diagnostics: [{ ...requiredValue(broken.diagnostics[0]), message: "stale" }],
  });
  requiredValue(checker.calls[1]).finish({
    ...broken,
    diagnostics: [{ ...requiredValue(broken.diagnostics[0]), message: "current" }],
  });
  await vi.waitFor(async () => {
    expect(await store.takeNotifications(cwd)).toMatchObject([
      { parentToolCallId: "edit-b", results: [{ diagnostics: [{ message: "current" }] }] },
    ]);
  });
});
test("edits supersede old jobs; independent sources report partial readiness without changing text", async () => {
  const lsp = controlled("lsp");
  const lint = controlled("lint");
  const { store, cwd, file } = await fixture([lsp.source, lint.source]);
  store.schedule(file, "A", { cwd });
  await vi.waitFor(() => expect(lsp.calls).toHaveLength(1));
  await writeFile(file, "B");
  store.schedule(file, "B", { cwd });
  await vi.waitFor(() => expect(lint.calls).toHaveLength(2));
  expect(requiredValue(lsp.calls[0]).context.signal.aborted).toBe(true);
  requiredValue(lsp.calls[0]).finish(broken);
  requiredValue(lint.calls[0]).finish(broken);
  requiredValue(lint.calls[1]).finish(clean);
  const snapshot = await store.read(file, { cwd });
  expect(snapshot.content).toBe("B");
  expect(snapshot.results).toEqual([
    { source: "lsp", status: "pending", diagnostics: [] },
    { source: "lint", ...clean },
  ]);
  expect(await store.takeNotifications(cwd)).toEqual([]);
  requiredValue(lsp.calls[1]).finish(broken);
  await vi.waitFor(async () =>
    expect((await store.read(file, { cwd })).results[0]).toEqual({ source: "lsp", ...broken }),
  );
  expect((await store.takeNotifications(cwd))[0]?.results[0]).toEqual({ source: "lsp", ...broken });
  expect(await store.takeNotifications(cwd)).toEqual([]);
  requiredValue(lsp.calls[1]).context.publish(clean);
  await vi.waitFor(async () =>
    expect((await store.read(file, { cwd })).results[0]).toEqual({ source: "lsp", ...clean }),
  );
  expect(await store.takeNotifications(cwd)).toEqual([]);
  requiredValue(lsp.calls[1]).context.publish(broken);
  await vi.waitFor(async () =>
    expect((await store.read(file, { cwd })).results[0]).toEqual({ source: "lsp", ...broken }),
  );
  expect((await store.takeNotifications(cwd))[0]?.results).toEqual([{ source: "lsp", ...broken }]);
  expect(await readFile(file, "utf8")).toBe("B");
});

test.each(["ready", "snapshot", "unversioned", "unavailable"] as const)(
  "empty %s reports stay readable without automatic notifications",
  async (status) => {
    const report: IdeDiagnosticReport = { status, diagnostics: [] };
    const { store, cwd, file } = await fixture([{ id: "check", diagnose: async () => report }]);
    await vi.waitFor(async () =>
      expect((await store.read(file, { cwd })).results).toEqual([{ source: "check", ...report }]),
    );
    expect(await store.takeNotifications(cwd)).toEqual([]);
  },
);

test("a passing failure stays silent, and the next read checks again", async () => {
  const refused: IdeDiagnosticReport = {
    status: "unavailable",
    diagnostics: [],
    reason: "no free language server",
    transient: true,
  };
  let free = false;
  const diagnose = async () => (free ? broken : refused);
  const clean = vi.fn(async (): Promise<IdeDiagnosticReport> => ({ ...broken, diagnostics: [] }));
  // The clean source comes first: it publishes before the refusal does.
  const { store, cwd, file } = await fixture([
    { id: "lint", diagnose: clean },
    { id: "lsp", diagnose },
  ]);
  const lsp = async () => (await store.read(file, { cwd })).results[1];
  expect(await lsp()).toEqual({ source: "lsp", ...refused });
  expect(await lsp()).toEqual({ source: "lsp", ...refused });
  expect(await store.takeNotifications(cwd)).toEqual([]);

  free = true;
  expect(await lsp()).toEqual({ source: "lsp", ...broken });
  // Only the failed check runs again.
  expect(clean).toHaveBeenCalledOnce();
});

test("actual tool names survive storage and replace the registered wrapper ID", async () => {
  const report = { ...broken, source: "eslint_d" };
  const { store, cwd, file } = await fixture([{ id: "lint", diagnose: async () => report }]);
  await vi.waitFor(async () => expect((await store.read(file, { cwd })).results).toEqual([report]));
  expect((await store.takeNotifications(cwd))[0]?.results).toEqual([report]);
});
test("the agent gets each error once, without warnings, and again when it comes back", async () => {
  const checker = controlled("tsc");
  const { store, cwd, file } = await fixture([checker.source]);
  const problem = (line: number, message: string, severity: "error" | "warning" = "error") => ({
    line,
    column: 1,
    severity,
    code: "7",
    message,
  });
  let revision = 0;
  const afterEdit = async (...diagnostics: ReturnType<typeof problem>[]) => {
    const content = `revision ${revision++}`;
    await writeFile(file, content);
    store.schedule(file, content, { cwd });
    await vi.waitFor(() => expect(checker.calls).toHaveLength(revision));
    requiredValue(checker.calls[revision - 1]).finish({ status: "ready", diagnostics });
    await vi.waitFor(async () =>
      expect((await store.read(file, { cwd })).results[0]?.status).toBe("ready"),
    );
    return (await store.takeNotifications(cwd)).map((item) => item.text);
  };

  expect(await afterEdit(problem(3, "first"), problem(4, "untidy", "warning"))).toEqual([
    "example.ts:3 first (tsc 7)",
  ]);
  // The edit moved the known error and caused the same one in a second place.
  expect(await afterEdit(problem(5, "first"), problem(9, "first"))).toEqual([
    "example.ts:9 first (tsc 7)",
  ]);
  expect(await afterEdit(problem(6, "untidy", "warning"))).toEqual([""]);
  expect(await afterEdit(problem(5, "first"))).toEqual(["example.ts:5 first (tsc 7)"]);
  expect(await afterEdit()).toEqual([]);
  expect(await afterEdit(problem(5, "first"))).toEqual(["example.ts:5 first (tsc 7)"]);
  const many = Array.from({ length: 12 }, (_, index) => problem(index + 1, `many ${index}`));
  expect((await afterEdit(...many))[0]?.split("\n")).toHaveLength(11);
});

test("missing sources stay silent", async () => {
  const { store, cwd, file } = await fixture([]);
  expect((await store.read(file, { cwd })).results[0]?.status).toBe("unavailable");
  expect(await store.takeNotifications(cwd)).toEqual([]);
});

test.each(["error", "warning", "info", "hint"] as const)(
  "nonempty %s reports survive filtering and unrelated empty updates stay silent",
  async (severity) => {
    const idle = controlled("idle");
    const report: IdeDiagnosticReport = {
      status: "snapshot",
      diagnostics: [{ severity, line: 1, column: 1, code: "fixture", message: "Finding" }],
    };
    const { store, cwd, file } = await fixture([
      idle.source,
      { id: "findings", diagnose: async () => report },
    ]);
    await vi.waitFor(async () =>
      expect((await store.read(file, { cwd })).results[1]?.diagnostics).toHaveLength(1),
    );
    expect((await store.takeNotifications(cwd))[0]?.results).toEqual([
      { source: "findings", ...report },
    ]);
    requiredValue(idle.calls[0]).finish({ status: "unavailable", diagnostics: [] });
    await vi.waitFor(async () =>
      expect((await store.read(file, { cwd })).results[0]?.status).toBe("unavailable"),
    );
    expect(await store.takeNotifications(cwd)).toEqual([]);
  },
);
test("reads reuse current results and detect changes outside the IDE", async () => {
  const diagnose = vi.fn(async () => clean);
  const { store, cwd, file } = await fixture([{ id: "lint", diagnose }]);
  await store.read(file, { cwd });
  await store.read(file, { cwd });
  expect(diagnose).toHaveBeenCalledTimes(1);
  await writeFile(file, "external change");
  expect((await store.read(file, { cwd })).content).toBe("external change");
  expect(diagnose).toHaveBeenCalledTimes(2);
});

test("failed and timed-out sources are unavailable rather than clean", async () => {
  const stuck = controlled("stuck");
  const { store, cwd, file } = await fixture(
    [
      stuck.source,
      {
        id: "failed",
        diagnose: async () => {
          throw new Error("Provider failed");
        },
      },
      { id: "ready", diagnose: async () => broken },
    ],
    { checkTimeoutMs: 20 },
  );
  await vi.waitFor(async () => {
    const results = (await store.read(file, { cwd })).results;
    expect(results[0]?.status).toBe("unavailable");
    expect(results[1]?.status).toBe("unavailable");
    expect(results[2]?.diagnostics).toHaveLength(1);
  });
  expect(requiredValue(stuck.calls[0]).context.signal.aborted).toBe(true);
  expect((await store.takeNotifications(cwd))[0]?.results).toEqual([
    { source: "ready", ...broken },
  ]);
  requiredValue(stuck.calls[0]).context.publish(clean);
  expect((await store.read(file, { cwd })).results[0]?.status).toBe("unavailable");
});

test("shutdown invalidates late publications and pending notifications", async () => {
  const provider = controlled("lsp");
  const { store, cwd, file } = await fixture([provider.source]);
  store.schedule(file, "A", { cwd });
  await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
  store.dispose();
  requiredValue(provider.calls[0]).finish(broken);
  requiredValue(provider.calls[0]).context.publish(broken);
  expect(await store.takeNotifications(cwd)).toEqual([]);
  await expect(store.read(file, { cwd })).rejects.toThrow("session has ended");
});

test("workspace identities isolate the same relative file name", async () => {
  const provider = controlled("lsp");
  const { store, cwd, file } = await fixture([provider.source]);
  const otherCwd = path.join(cwd, "other");
  await mkdir(otherCwd);
  const other = path.join(otherCwd, "example.ts");
  await writeFile(other, "A");
  store.schedule(file, "A", { cwd });
  store.schedule(other, "A", { cwd: otherCwd });
  await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
  expect(await store.takeNotifications(cwd)).toEqual([]);
  expect(await store.takeNotifications(otherCwd)).toEqual([]);
  for (const call of provider.calls) call.finish(broken);
  await vi.waitFor(async () => {
    expect((await store.read(file, { cwd })).results[0]?.diagnostics).toHaveLength(1);
    expect((await store.read(other, { cwd: otherCwd })).results[0]?.diagnostics).toHaveLength(1);
  });
  expect(await store.takeNotifications(cwd)).toHaveLength(1);
  expect(await store.takeNotifications(otherCwd)).toHaveLength(1);
});

test("publication signals delivery without a read or model boundary and stops after disposal", async () => {
  const lsp = controlled("lsp");
  const { store, cwd, file } = await fixture([lsp.source]);
  const changed = vi.fn();
  const unsubscribe = store.onDidChange(changed);
  store.schedule(file, "A", { cwd });
  await vi.waitFor(() => expect(lsp.calls).toHaveLength(1));
  expect(changed).not.toHaveBeenCalled();
  requiredValue(lsp.calls[0]).finish(broken);
  await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith(cwd, true));
  expect(await store.takeNotifications(cwd)).toHaveLength(1);
  unsubscribe();
  requiredValue(lsp.calls[0]).context.publish(clean);
  await vi.waitFor(async () =>
    expect((await store.read(file, { cwd })).results[0]?.diagnostics).toEqual([]),
  );
  expect(changed).toHaveBeenCalledTimes(1);
  store.onDidChange(changed);
  store.dispose();
  requiredValue(lsp.calls[0]).context.publish(broken);
  expect(changed).toHaveBeenCalledTimes(1);
});

test("complete reads wait for ready reports and reject unavailable sources", async () => {
  const check = controlled("check");
  const { store, cwd, file } = await fixture([check.source]);
  const pending = store.read(file, { cwd, mode: "complete" });
  await vi.waitFor(() => expect(check.calls).toHaveLength(1));
  requiredValue(check.calls[0]).finish(clean);
  expect((await pending).results).toEqual([{ source: "check", ...clean }]);
  const unavailable = await fixture([]);
  await expect(
    unavailable.store.read(unavailable.file, { cwd: unavailable.cwd, mode: "complete" }),
  ).rejects.toMatchObject({ code: "DIAGNOSTICS_UNAVAILABLE" });
});

test("complete reads time out on incomplete snapshots", async () => {
  const { store, cwd, file } = await fixture(
    [{ id: "check", diagnose: async () => ({ status: "snapshot", diagnostics: [] }) }],
    { checkTimeoutMs: 20 },
  );
  await expect(store.read(file, { cwd, mode: "complete" })).rejects.toMatchObject({
    code: "DIAGNOSTICS_TIMEOUT",
  });
});

test("snapshot reads do not wait and cancelling a complete read keeps shared checks alive", async () => {
  const check = controlled("check");
  const { store, cwd, file } = await fixture([check.source], { readWaitMs: 30_000 });
  const snapshot = await store.read(file, { cwd, mode: "snapshot" });
  expect(snapshot.results[0]?.status).toBe("pending");
  const controller = new AbortController();
  const pending = store.read(file, { cwd, mode: "complete", signal: controller.signal });
  const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(check.calls).toHaveLength(1));
  controller.abort();
  await rejection;
  expect(requiredValue(check.calls[0]).context.signal.aborted).toBe(false);
  requiredValue(check.calls[0]).finish(clean);
});

/** A project where shop.ts uses price.ts. The text of price.ts decides what is wrong in shop.ts. */
async function projectWithUser(
  errorsOfShop: (price: string) => string[],
  removedNames?: readonly string[],
) {
  const edits: string[] = [];
  const checked: string[] = [];
  const source: IdeDiagnosticSource = {
    id: "types",
    async diagnose(filePath) {
      checked.push(path.basename(filePath));
      const messages =
        path.basename(filePath) === "shop.ts" ? errorsOfShop(await readFile(file, "utf8")) : [];
      return {
        status: "ready",
        diagnostics: messages.map((message, index) => ({
          line: index + 1,
          column: 1,
          severity: "error" as const,
          code: "type",
          message,
        })),
      };
    },
    affectedFiles(_filePath, { before, after }) {
      edits.push(`${before}>${after}`);
      return Promise.resolve([{ filePath: shop, ...(removedNames && { removedNames }) }]);
    },
  };
  const { store, cwd, file } = await fixture([source]);
  const shop = path.join(cwd, "shop.ts");
  await writeFile(shop, "total(100);\nother();");
  const save = async (before: string, after: string) => {
    await writeFile(file, after);
    store.schedule(file, after, { cwd, before });
  };
  const nextErrors = () =>
    vi.waitFor(async () => {
      const texts = (await store.takeNotifications(cwd)).map(({ isAffected, text }) => ({
        isAffected: isAffected ?? false,
        text,
      }));
      expect(texts).not.toEqual([]);
      return texts;
    });
  return { store, cwd, file, shop, save, nextErrors, edits, checked };
}

test("an edit reports the error that it causes in a file that nobody edited", async () => {
  const { save, nextErrors } = await projectWithUser((price) =>
    price === "broken" ? ["Wrong argument"] : [],
  );
  await save("good", "broken");
  expect(await nextErrors()).toEqual([
    { isAffected: true, text: "shop.ts:1 Wrong argument (types type)" },
  ]);
});

test("an error in a file that was clean before the edit is a new error", async () => {
  const { store, cwd, shop, save, nextErrors } = await projectWithUser((price) =>
    price === "broken" ? ["Wrong argument"] : [],
  );
  await store.read(shop, { cwd, mode: "complete" });
  await save("good", "broken");
  expect(await nextErrors()).toMatchObject([{ isAffected: false }]);
});

test("a repaired error of another file is reported again when it comes back", async () => {
  const { store, cwd, save, nextErrors, checked } = await projectWithUser((price) =>
    price === "good" ? [] : ["Wrong argument"],
  );
  await save("good", "broken");
  await nextErrors();
  await save("broken", "good");
  await vi.waitFor(() => expect(checked.filter((file) => file === "shop.ts")).toHaveLength(2));
  await vi.waitFor(async () =>
    expect(
      (await store.read(path.join(cwd, "shop.ts"), { cwd, mode: "complete" })).results,
    ).toMatchObject([{ status: "ready", diagnostics: [] }]),
  );
  expect(await store.takeNotifications(cwd)).toEqual([]);
  await save("good", "broken again");
  expect((await nextErrors()).map(({ text }) => text)).toEqual([
    "shop.ts:1 Wrong argument (types type)",
  ]);
});

test("a second edit does not lose what the first one broke", async () => {
  const { store, cwd, file, nextErrors, edits } = await projectWithUser(() => ["Wrong argument"]);
  await writeFile(file, "second");
  store.schedule(file, "first", { cwd, before: "good" });
  store.schedule(file, "second", { cwd, before: "first" });
  await nextErrors();
  expect(edits.at(-1)).toBe("good>second");
});

test("a file that only has a removed name reports only errors about this name", async () => {
  const { save, nextErrors } = await projectWithUser(
    () => ["Unresolved import", "Unrelated", "No export 'total'"],
    ["total"],
  );
  await save("good", "renamed");
  expect((await nextErrors()).map(({ text }) => text)).toEqual([
    "shop.ts:1 Unresolved import (types type)\nshop.ts:3 No export 'total' (types type)",
  ]);
});
