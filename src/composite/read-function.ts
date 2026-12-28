import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sandboxReadSource } from "pi-agent-read/api/script-read-source";
import { installScriptFunction, toolRequestSource } from "pi-agent-text-editor/api/codemode-script";

/** Gives scripts `read(source, { filter, map })`, which returns ordinary JavaScript values. */
export function registerReadFunction(pi: ExtensionAPI): void {
  const source = JSON.stringify(`(${sandboxReadSource})`);
  const media = '()=>["watch","listen"].filter(name=>typeof tools[name]==="function")';
  installScriptFunction(
    pi,
    "read",
    `(0,eval)(${source})(${toolRequestSource("read")},value=>image(value),${media},base64=>Uint8Array.fromBase64(base64))`,
    { keepTool: true },
  );
}
