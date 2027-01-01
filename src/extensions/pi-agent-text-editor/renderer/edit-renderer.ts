import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import type { EditRenderer } from "#src/extensions/pi-agent-text-editor/edit-drawing.ts";
import { MutationPanel } from "./mutation-panel.ts";
import { mutationResources } from "./mutation-result.ts";

export type ToolPresentation = "full" | "compact" | "disabled";

/** Shows an edit as one panel: the name with the path, and then the diff of each file. */
export function createEditRenderer(
  presentation: () => ToolPresentation,
  displayName: string,
): EditRenderer {
  const showDiffs = (panel: MutationPanel, expanded: boolean) => {
    const mode = expanded ? "full" : presentation();
    panel.setExpanded(mode === "full");
    panel.setDiffsVisible(mode !== "disabled");
  };
  return {
    renderCall(input: unknown, theme, { state, isError, expanded }) {
      const panel = panelOf(state as PanelState, theme);
      const path = pathOf(input);
      panel.setBackground(isError ? "toolErrorBg" : "toolPendingBg");
      panel.setResourceLabelsVisible(path === undefined);
      const name = theme.fg("toolTitle", theme.bold(displayName));
      const link = path === undefined ? "" : theme.underline(theme.fg("accent", path));
      panel.setHeader(`${name} ${link}`, [], expanded);
      showDiffs(panel, expanded);
      return panel;
    },
    renderResult({ content, details }, { expanded }, theme, { state, isError }) {
      const panel = panelOf(state as PanelState, theme);
      panel.setBackground(isError ? "toolErrorBg" : "toolSuccessBg");
      const resources = mutationResources(details);
      if (resources.length > 1) panel.setResourceLabelsVisible(true);
      panel.setResultResources(resources);
      showDiffs(panel, expanded);
      if (!isError) return new Text("", 0, 0);
      const reason = content.flatMap((block) => (block.type === "text" ? [block.text] : []));
      return new Text(theme.fg("error", reason.join("\n")), 1, 0);
    },
  };
}

interface PanelState {
  panel?: MutationPanel;
}

/** The call and its result share one panel, which Pi keeps in the state of the row. */
function panelOf(state: PanelState, theme: Theme): MutationPanel {
  const panel = (state.panel ??= new MutationPanel(theme, false));
  panel.setTheme(theme);
  return panel;
}

function pathOf(input: unknown): string | undefined {
  return input !== null &&
    typeof input === "object" &&
    "path" in input &&
    typeof input.path === "string" &&
    input.path !== ""
    ? input.path
    : undefined;
}
