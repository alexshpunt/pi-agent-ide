import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectBeforeEditHook } from "#src/api/hooks.ts";

export default async function (pi: ExtensionAPI) {
  await connectBeforeEditHook(pi, {
    id: "path-policy",
    pathsOnly: true,
    run: ({ resources }) =>
      resources.some(({ resourceSource }) => resourceSource.endsWith("blocked.txt"))
        ? { decision: "deny", reason: "fixture path" }
        : { decision: "allow" },
  });
}
