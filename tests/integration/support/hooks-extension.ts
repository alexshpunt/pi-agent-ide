import { appendFile } from "node:fs/promises";
import path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  connectAfterEditHook,
  connectAfterReadHook,
  connectBeforeEditHook,
  connectBeforeReadHook,
} from "#src/api/hooks.ts";

/** Denies names with `locked`, breaks at names with `broken` and records what it sees. */
export default function (pi: ExtensionAPI) {
  const decide = (name: string, reason: string) => {
    if (name.includes("broken")) throw new Error("the hook broke");
    return name.includes("locked")
      ? ({ decision: "deny", reason } as const)
      : ({ decision: "allow" } as const);
  };
  void connectBeforeReadHook(pi, {
    id: "protect-read",
    run: ({ resourceSource }) => decide(resourceSource, "fixture read lock"),
  });
  void connectBeforeEditHook(pi, {
    id: "protect-edit",
    run: ({ resources }) =>
      decide(resources.map((resource) => resource.resourceSource).join(), "fixture edit lock"),
  });
  void connectAfterReadHook(pi, {
    id: "record-read",
    run: ({ cwd, resourceSource }) =>
      appendFile(path.join(cwd, "hooks.log"), `read ${path.basename(resourceSource)}\n`),
  });
  void connectAfterEditHook(pi, {
    id: "review-edit",
    run: async ({ cwd, resourceSource, before, after }) => {
      await appendFile(
        path.join(cwd, "hooks.log"),
        `edit ${path.basename(resourceSource)} ${JSON.stringify([before.content, after.content])}\n`,
      );
      return { feedback: `fixture feedback for ${path.basename(resourceSource)}` };
    },
  });
}
