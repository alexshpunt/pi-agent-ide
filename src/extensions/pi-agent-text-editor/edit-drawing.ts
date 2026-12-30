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

/** Asks for the renderer. The module that has it can load before or after the tool, or be off. */
const EDIT_RENDERER_REQUEST = "pi-agent-text-editor:edit-renderer";

type RendererRequest = (renderer: EditRenderer) => void;

export function provideEditRenderer(events: HostEvents, renderer: EditRenderer): () => void {
  return events.on(EDIT_RENDERER_REQUEST, (accept) => {
    (accept as RendererRequest)(renderer);
  });
}

/** The look of `edit`. Without a renderer, an edit shows nothing. */
export function editDrawing(events: HostEvents): ToolRenderers {
  let found: EditRenderer | undefined;
  const renderer = (): EditRenderer | undefined => {
    if (found === undefined)
      events.emit(EDIT_RENDERER_REQUEST, ((offered) => {
        found = offered;
      }) satisfies RendererRequest);
    return found;
  };
  return {
    renderShell: "self",
    renderCall: (...call) => renderer()?.renderCall?.(...call) ?? new Container(),
    renderResult: (result, options, theme, context) =>
      renderer()?.renderResult?.(
        { ...result, details: result.details as MutationDetails },
        options,
        theme,
        context,
      ) ?? new Container(),
  };
}
