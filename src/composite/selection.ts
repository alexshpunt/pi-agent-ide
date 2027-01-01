import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModuleContext } from "agent-ide-axi/module-context";
import type { SelectableModule } from "agent-ide-axi/settings/module-selection";

export { selectModules as selectBuiltinExtensions } from "agent-ide-axi/settings/module-selection";

/** One independently usable built-in extension of Pi Agent IDE. */
export interface BuiltinExtension extends SelectableModule {
  readonly name?: string;
  readonly description?: string;
  readonly register: (pi: ExtensionAPI, context: ModuleContext) => void | Promise<void>;
}
