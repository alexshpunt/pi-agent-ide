import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAfterReadHook } from "#src/api/hooks.ts";

export default function (pi: ExtensionAPI) {
  void connectAfterReadHook(pi, {
    id: "record-read",
    async run({ cwd, toolCallId, nested, requestedSource, resourceSource, resolvedBy, text }) {
      // Record the Resource relative to Pi's own workspace, which can differ from the test's path.
      const resource = path.isAbsolute(resourceSource)
        ? path.relative(cwd, resourceSource)
        : `not absolute: ${resourceSource}`;
      await appendFile(
        path.join(cwd, "read-events.jsonl"),
        `${JSON.stringify({ toolCallId, nested, requestedSource, resource, resolvedBy, text })}\n`,
      );
    },
  });
  void connectAfterReadHook(pi, {
    id: "throw-after-read",
    run() {
      throw new Error("Observer failure must not change the Read result");
    },
  });
}
