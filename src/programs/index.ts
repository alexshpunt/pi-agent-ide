import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerProgramsCore from "agent-ide-axi/programs";
import type { ProgramsView } from "agent-ide-axi/programs/extension";

const STATUS = "agent-ide-programs";

export default async function registerPrograms(pi: ExtensionAPI): Promise<void> {
  await registerProgramsCore(pi, programsView(pi));
}

/** Shows the installation of the programs in the status line and in notices of Pi. */
export function programsView(pi: Pick<ExtensionAPI, "on">): ProgramsView {
  let ui: ExtensionContext["ui"] | undefined;
  pi.on("session_start", (_event, context) => {
    ui = context.hasUI ? context.ui : undefined;
  });
  return {
    isVisible: () => ui !== undefined,
    showProgress: (text) => ui?.setStatus(STATUS, text),
    showResult: (text, level) => ui?.notify(text, level),
  };
}
