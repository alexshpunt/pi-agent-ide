import { expect, test } from "vitest";
import { editorSshRegistry } from "./editor-registry.ts";

const targets = [{ id: "box", host: "box", workspace: "/work" }] as const;

test("editor and formatter share a target worker only within the same registration and configuration", () => {
  const context = { preferences: {} };
  const first = editorSshRegistry(context, targets);
  expect(editorSshRegistry(context, targets).resolve("ssh://box/work/a")?.backend).toBe(
    first.resolve("ssh://box/work/a")?.backend,
  );
  expect(editorSshRegistry({ preferences: {} }, targets)).not.toBe(first);
  const changed = editorSshRegistry(context, [{ ...targets[0], host: "different" }]);
  expect(changed).not.toBe(first);
  expect(changed.resolve("ssh://box/work/a")?.backend.target.host).toBe("different");
  expect(editorSshRegistry(undefined, targets)).not.toBe(editorSshRegistry(undefined, targets));
});
