import type { ToolDefinition, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import type { HostEvents } from "agent-ide-host";
import type { MutationDetails } from "pi-agent-text-editor/api/mutation-result";
import type { TSchema } from "typebox";

/** How the edits of a script look for the person. */
export type EditRenderer = Pick<
  ToolDefinition<TSchema, MutationDetails>,
  "renderCall" | "renderResult"
>;

/** One renderer for each session, because the events belong to a session. */
const renderers = new WeakMap<HostEvents, EditRenderer>();

/** The module that shows edits can load before or after the tool, or be off. */
export function setEditRenderer(events: HostEvents, renderer: EditRenderer): void {
  renderers.set(events, renderer);
}

/** The look of `edit`. Without a renderer, an edit shows nothing. */
export function editDrawing(events: HostEvents): ToolRenderers {
  return {
    renderShell: "self",
    renderCall: (...call) => renderers.get(events)?.renderCall?.(...call) ?? new Container(),
    renderResult: (result, options, theme, context) =>
      renderers
        .get(events)
        ?.renderResult?.(
          { ...result, details: result.details as MutationDetails },
          options,
          theme,
          context,
        ) ?? new Container(),
  };
}
