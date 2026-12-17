import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { TEXT_EDITOR_API_VERSION, TEXT_EDITOR_PROTOCOL } from "#src/api/plugin-protocol.ts";
import { createTextEditorCore } from "#src/core/text-editor-core.ts";

async function slowOwner() {
  const core = createTextEditorCore();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let written = "before";
  await core.registerPlugin({
    id: "slow-owner",
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    setup(api) {
      api.addResolver({
        resolver: {
          id: "slow-owner",
          async tryResolve(source) {
            await ready;
            return {
              kind: "resolved",
              resource: {
                source,
                async read() {
                  return [{ type: "text", text: written }];
                },
                async write(content) {
                  written = content[0].type === "text" ? content[0].text : "";
                },
              },
            };
          },
        },
      });
    },
  });
  return { core, release, contents: () => written };
}

test("a slow SSH owner can resolve before a text edit", async () => {
  const fixture = await slowOwner();
  const editing = fixture.core.editText(
    "ssh://host/project/note.txt",
    { cwd: "/workspace" },
    () => ({ text: "after", result: undefined }),
  );
  const result = editing.catch((error: unknown) => error);
  await delay(5_200);
  fixture.release();
  expect(await result).toMatchObject({ kind: "completed" });
  expect(fixture.contents()).toBe("after");
}, 15_000);

test("a slow owner is allowed when a relative edit uses an SSH working directory", async () => {
  const fixture = await slowOwner();
  const editing = fixture.core.editTexts(
    [{ source: "note.txt", read: true }],
    { cwd: "ssh://host/project" },
    (texts) => ({
      changes: new Map(
        [...texts.keys()].map((source) => [source, [{ from: 0, to: 6, insert: "after" }]]),
      ),
      result: undefined,
    }),
  );
  const result = editing.catch((error: unknown) => error);
  await delay(5_200);
  fixture.release();
  expect(await result).toMatchObject({ kind: "completed" });
  expect(fixture.contents()).toBe("after");
}, 15_000);

test("an unresolved local owner still times out without writing", async () => {
  const fixture = await slowOwner();
  const editing = fixture.core.editText("note.txt", { cwd: "/workspace" }, () => ({
    text: "after",
    result: undefined,
  }));
  const result = editing.catch((error: unknown) => error);
  await delay(5_200);
  fixture.release();
  expect(await result).toMatchObject({ code: "RESOURCE_WAIT_TIMEOUT" });
  expect(fixture.contents()).toBe("before");
}, 15_000);

test("cancelling while the SSH owner resolves prevents the edit", async () => {
  const fixture = await slowOwner();
  const controller = new AbortController();
  const editing = fixture.core.editText(
    "ssh://host/project/note.txt",
    { cwd: "/workspace", signal: controller.signal },
    () => ({ text: "after", result: undefined }),
  );
  controller.abort();
  await expect(editing).rejects.toMatchObject({ name: "AbortError" });
  fixture.release();
  expect(fixture.contents()).toBe("before");
});

test("an SSH file reservation permits covered nested edits and cancels queued edits", async () => {
  const core = createTextEditorCore();
  const scope = {
    cwd: "/workspace",
    sources: ["ssh://host/project/note.txt"],
    allowNestedEdits: true,
  };
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let nested = false;
  const first = core.enqueueFileOperation(
    async () => {
      await core.enqueueFileOperation(
        async () => {
          nested = true;
        },
        undefined,
        scope,
      );
      await blocked;
    },
    undefined,
    scope,
  );
  const controller = new AbortController();
  const second = core.enqueueFileOperation(
    async () => {
      throw new Error("cancelled operation ran");
    },
    controller.signal,
    scope,
  );
  controller.abort();
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  release();
  await first;
  expect(nested).toBe(true);
});
