import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Reports idle external memory after a full collection in the Pi process. */
export default function astMemoryProbe(pi: ExtensionAPI): void {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  pi.registerTool({
    name: "ast_memory_probe",
    label: "Memory probe",
    description: "Measure idle external memory.",
    parameters: Type.Object({}),
    async execute() {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      collect();
      return { content: [{ type: "text", text: String(process.memoryUsage().external) }], details: {} };
    },
  });
}
