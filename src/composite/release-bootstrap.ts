import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadWithPretransforms } from "./release-pretransform.ts";

declare const require: unknown;

/** Load through the host jiti so aliases, module identity and reload remain host-owned. */
export default async function bootstrap(pi: ExtensionAPI): Promise<void> {
  const loader = typeof require === "function" ? require : undefined;
  const directory = path.dirname(fileURLToPath(import.meta.url));
  await loadWithPretransforms(loader, directory, async () => {
    const entryName = "./pi-agent-ide.js";
    const entry = (await import(entryName)) as { default: (api: ExtensionAPI) => void | Promise<void> };
    await entry.default(pi);
  });
}
