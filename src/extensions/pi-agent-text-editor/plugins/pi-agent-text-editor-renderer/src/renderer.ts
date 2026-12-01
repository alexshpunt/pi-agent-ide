import { requiredValue } from "pi-agent-invariant";
import { Text } from "@earendil-works/pi-tui";

import {
  TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH,
  type ToolCallAnchorRenderPatch,
} from "pi-agent-tool-call-interception";
import { singleLine, type ToolCallHeaderDetail } from "pi-agent-tool-ui";
import { NEXT_TOOL_CALL_DRAIN_MS, type MutationAnimationPressure } from "./animation-pressure.ts";

import { freezeMutationViewports, type FrozenMutationViewports } from "./frozen-viewport.ts";
import { MutationPanel } from "./mutation-panel.ts";
import {
  advanceTypingProjectionResources,
  extendTypingPreviewResources,
  preserveCompletedTypingRows,
  projectTypingResources,
} from "./mutation-projection.ts";
import { resolveMutationResultResources } from "./mutation-result.ts";
import { compactMutationDetails } from "./persisted-result.ts";
import { TYPING_FRAME_INTERVAL_MS, TypingInterpolation } from "./typing-interpolation.ts";

import type { MutationRenderResource } from "./render-resource.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";

import { isLineAnchor, SEARCH_HIGHLIGHT_CLOSE, SEARCH_HIGHLIGHT_OPEN } from "pi-agent-text";
import type { TextMutationPreviewResource } from "pi-agent-text-editor/api/mutation-preview";
import {
  NO_TEXT_TARGET,
  type FileMutationBatchResult,
} from "pi-agent-text-editor/api/mutation-result";
import { isDiffStatusContribution } from "pi-agent-text-editor/api/post-edit";
import type { MutationDiffStatus } from "pi-agent-text-editor/api/mutation-result";
import type { AnyTextMutationToolRegistration } from "pi-agent-text-editor/api/mutation-tool";
import type { TextEditorPluginApi } from "pi-agent-text-editor/api/plugin-protocol";
import type { TextEditorToolRendererRegistration } from "pi-agent-text-editor/api/tool-renderer";

type ToolPresentation = "full" | "compact" | "disabled";
type RenderRegistration = AnyTextMutationToolRegistration & { readonly displayName?: string };

type MutationRenderOutcome =
  | { readonly kind: "completed"; readonly resources: readonly MutationRenderResource[] }
  | { readonly kind: "failed"; readonly reason: string };

const NO_TOOL_CALL_DETAILS: readonly ToolCallHeaderDetail[] = [];
const MAX_EXPANDED_ARGUMENT_CHARS = 120;

interface PreviewRequest {
  readonly identity: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly generated: string;
  readonly cwd: string;
}

interface PreviewTarget {
  readonly identity: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly generated: string;
  readonly resources: readonly TextMutationPreviewResource[];
}

interface PendingResult {
  readonly details: FileMutationBatchResult | undefined;
  readonly expanded: boolean;
  readonly theme: Theme;
}

interface RenderState {
  registration: RenderRegistration;
  epoch?: number;
  controller?: AbortController;
  key?: string;
  preview?: MutationRenderOutcome;
  viewports?: FrozenMutationViewports;
  panel?: MutationPanel;

  stableHeader?: { readonly value: string; readonly expanded: boolean };
  input?: Readonly<Record<string, unknown>>;
  theme?: Theme;
  cwd?: string;
  expanded?: boolean;
  presentation?: ToolPresentation;
  invalidate?: () => void;
  latestGenerated?: string;
  typing?: TypingInterpolation;
  target?: PreviewTarget;
  queuedPreview?: PreviewRequest;
  previewRunning?: boolean;
  timer?: ReturnType<typeof setInterval>;

  displayedResources?: readonly MutationRenderResource[];
  displayedText?: string;
  [TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH]?: ToolCallAnchorRenderPatch;

  pendingResult?: PendingResult;
  releaseAnimationPressure?: () => void;
}

function mutationRenderState(
  state: Partial<RenderState>,
  registration: RenderRegistration,
): RenderState {
  return Object.assign(state, { registration: state.registration ?? registration });
}

/** Register mutation renderers with optional model-stream animation pressure. */
export function registerMutationRenderers(
  api: TextEditorPluginApi,
  animationPressure?: MutationAnimationPressure,
  animationsEnabled: () => boolean = () => true,
  presentation: ToolPresentation | (() => ToolPresentation) = "compact",
  displayName?: (name: string) => string,
): void {
  api.onMutationTool((registration) => {
    api.addToolRenderer(
      createRenderer(
        api,
        displayName === undefined
          ? registration
          : { ...registration, displayName: displayName(registration.name) },
        animationPressure,
        animationsEnabled,
        presentation,
        displayName,
      ),
    );
  });
}

function createRenderer(
  api: TextEditorPluginApi,
  registration: RenderRegistration,
  animationPressure: MutationAnimationPressure | undefined,
  animationsEnabled: () => boolean,
  presentationSource: ToolPresentation | (() => ToolPresentation),
  displayName: ((name: string) => string) | undefined,
): TextEditorToolRendererRegistration {
  const getPresentation = () =>
    typeof presentationSource === "function" ? presentationSource() : presentationSource;
  const tool = registration.name;

  return {
    tool,
    fallback: true,
    persistResult: compactMutationDetails,
    renderCall(arguments_, theme, context) {
      const component = panel(context.lastComponent, theme, false);
      const input = asInput(arguments_);
      const state = mutationRenderState(context.state as Partial<RenderState>, registration);
      const now = performance.now();
      state.panel = component;
      state.input = input;
      state.theme = theme;
      state.invalidate = context.invalidate;
      // renderCall runs on every frame, so reapply the project's viewport policy each time.
      state.cwd = context.cwd;
      const presentation = getPresentation();
      const mode = context.expanded ? "full" : presentation;
      state.presentation = presentation;
      component.setExpanded(mode === "full");
      component.setDiffsVisible(mode !== "disabled");
      state.expanded = context.expanded;

      component.setResourceLabelsVisible(
        stringValue(input[registration.source.field]) === undefined,
      );
      component.setBackground(context.isError ? "toolErrorBg" : "toolPendingBg");

      const generated = generatedText(tool, input);
      const renderedHeader = renderHeader(
        state.registration,
        input,
        state.preview,
        theme,
        state[TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH],
        context.expanded,
      );
      const sourceReady =
        stringValue(input[registration.source.field]) !== undefined ||
        state.preview?.kind === "completed";
      const argumentsReady =
        generatedField(tool) === undefined ? context.argsComplete : generated !== undefined;
      const canFreezeHeader = sourceReady && argumentsReady;
      const stableHeader =
        state.stableHeader?.expanded === context.expanded
          ? state.stableHeader
          : { value: renderedHeader, expanded: context.expanded };
      if (canFreezeHeader) {
        state.stableHeader = stableHeader;
      }
      component.setHeader(
        canFreezeHeader ? stableHeader.value : renderedHeader,
        mutationCallDetails(registration.name, input, context.expanded),
        context.expanded,
      );

      if (!context.isPartial && !context.argsComplete) {
        disposeRenderState(state);
        return component;
      }

      const isArgumentsComplete = context.argsComplete;
      const key = `${isArgumentsComplete ? "complete" : "typing"}:${JSON.stringify(input)}`;

      if (generated !== undefined && animationsEnabled()) {
        const typing = (state.typing ??= new TypingInterpolation());

        state.releaseAnimationPressure ??= animationPressure?.track(context.toolCallId, () => {
          state.typing?.finish(performance.now(), NEXT_TOOL_CALL_DRAIN_MS);
          ensureTypingTimer(state);
        });
        typing.observe(generated, now);
        state.latestGenerated = generated;

        if (isArgumentsComplete) {
          typing.finish(now);
        }

        if (state.key !== key && generated.length > 0) {
          state.key = key;
          const request = {
            identity: previewIdentity(tool, input),
            input,
            generated,
            cwd: context.cwd,
          } satisfies PreviewRequest;
          if (!advancePreviewTarget(state, request, now)) {
            queuePreview(state, request, api, tool);
          }
        }

        ensureTypingTimer(state);
      }

      if (state.preview?.kind === "completed" && !component.hasResources()) {
        component.setPreviewResources(state.preview.resources);
      }

      return component;
    },
    renderResult(result, options, theme, context) {
      const state = mutationRenderState(context.state as Partial<RenderState>, registration);
      const operations = [
        ...new Set(
          result.details.results?.flatMap(
            ({ data }) => data.operations?.map(({ operation }) => operation) ?? [],
          ),
        ),
      ];
      const name =
        operations.length > 1
          ? operations.map((operation) => displayName?.(operation) ?? operation).join(" + ")
          : registration.displayName;
      // A completed grouped result represents every operation, not just its final call.
      if (state.registration.displayName !== name) delete state.stableHeader;
      state.registration =
        name === registration.displayName ? registration : { ...registration, displayName: name };
      const viewports = state.viewports;
      state.theme = theme;
      state.cwd = context.cwd;
      state.invalidate = context.invalidate;

      state.expanded = options.expanded;
      const presentation = getPresentation();
      state.presentation = presentation;
      const mode = options.expanded ? "full" : presentation;
      state.panel?.setExpanded(mode === "full");
      state.panel?.setDiffsVisible(mode !== "disabled");

      state.panel?.setBackground(context.isError ? "toolErrorBg" : "toolSuccessBg");
      cancelPreviewWorker(state);
      const details = result.details;
      const truncated = mutationDetailsWereTruncated(details)
        ? theme.fg("warning", "Edit display shortened to fit the saved-result limit.")
        : "";
      const resources = resolveMutationResultResources(details, viewports, false);

      if (!context.isError && resources.length > 0) {
        const typing = state.typing;
        const canFinishTyping =
          typing !== undefined &&
          state.target !== undefined &&
          state.latestGenerated === state.target.generated;

        if (canFinishTyping && !typing.caughtUp) {
          typing.finish(performance.now());
          state.pendingResult = { details: result.details, expanded: options.expanded, theme };
          ensureTypingTimer(state);
          return new Text(truncated, 0, 0);
        }

        applyResultResources(
          state,
          resolveMutationResultResources(
            result.details,
            registration.name === "write" ? undefined : viewports,
          ),
          options.expanded,
          theme,
        );
        return new Text(
          [
            registration.name === "copy" &&
            typeof result.details.metadata?.targetUnavailable === "string"
              ? theme.fg(
                  "muted",
                  result.details.metadata.targetUnavailable === NO_TEXT_TARGET
                    ? `No verified text selection. ${NO_TEXT_TARGET}`
                    : "No verified text selection. Read the destination before further edits.",
                )
              : "",
            truncated,
          ]
            .filter(Boolean)
            .join("\n"),
          0,
          0,
        );
      }

      clearTypingRuntime(state);
      delete state.preview;
      delete state.viewports;
      state.panel?.setHeader(
        renderHeader(
          state.registration,
          state.input ?? {},
          undefined,
          theme,
          state[TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH],
          options.expanded,
        ),
        mutationCallDetails(registration.name, state.input ?? {}, options.expanded),
        options.expanded,
      );
      state.panel?.setPreviewResources([]);

      if (!context.isError && result.details.metadata?.emptyTargets === true) {
        return new Text(
          theme.fg(
            "muted",
            registration.name === "copy"
              ? "No changes: empty selection."
              : "No changes · empty target set",
          ),
          0,
          0,
        );
      }
      const summary = semanticMutationSummary(result.details);
      if (summary !== undefined) {
        const unavailable =
          result.details.metadata?.targetUnavailable === NO_TEXT_TARGET
            ? " · no verified text selection; not a text file"
            : typeof result.details.metadata?.targetUnavailable === "string"
              ? " · no verified text selection; read destination before further edits"
              : "";
        return new Text(
          [
            theme.fg(summary.color, summary.text + unavailable),
            ...summary.diffStatuses.map((status) => theme.fg(status.tone ?? "muted", status.text)),
            truncated,
          ]
            .filter(Boolean)
            .join("\n"),
          0,
          0,
        );
      }

      const output = result.content
        .filter(
          (item): item is { readonly type: "text"; readonly text: string } => item.type === "text",
        )
        .map((item) => item.text)
        .join("\n");
      const rollback =
        registration.name === "copy" ? result.details.metadata?.copyRollback : undefined;
      const uncertainExecution =
        registration.name === "copy" && result.details.metadata?.copyExecution === "uncertain";
      const displayedOutput = context.isError
        ? uncertainExecution
          ? "Copy failed · effects uncertain; read destination before retrying"
          : rollback === "restored"
            ? "Copy failed · changes rolled back"
            : rollback === "failed"
              ? "Copy failed · rollback failed; read destination before retrying"
              : userFacingFailure(output, result.details)
        : output;
      return new Text(
        [
          displayedOutput && theme.fg(context.isError ? "error" : "toolOutput", displayedOutput),
          truncated,
        ]
          .filter(Boolean)
          .join("\n"),
        0,
        0,
      );
    },
  };
}

function panel(previous: unknown, theme: Theme, ownsShell: boolean): MutationPanel {
  const component =
    previous instanceof MutationPanel ? previous : new MutationPanel(theme, ownsShell);
  component.setTheme(theme);
  return component;
}

function advancePreviewTarget(state: RenderState, request: PreviewRequest, now: number): boolean {
  const target = state.target;

  if (target?.identity !== request.identity) {
    return false;
  }

  const resources = extendTypingPreviewResources(
    target.resources,
    target.generated,
    request.generated,
  );

  if (resources === undefined) {
    return false;
  }

  if (state.previewRunning || state.queuedPreview !== undefined) {
    cancelPreviewWorker(state);
  }

  state.target = {
    identity: request.identity,
    input: request.input,
    generated: request.generated,
    resources,
  };
  state.typing?.setTarget(request.generated, now);
  return true;
}

function queuePreview(
  state: RenderState,
  request: PreviewRequest,
  api: TextEditorPluginApi,
  tool: string,
): void {
  state.queuedPreview = request;

  if (state.previewRunning) {
    return;
  }

  const epoch = state.epoch ?? 0;
  state.epoch = epoch;
  state.previewRunning = true;
  // Restored rows receive their saved result synchronously. Let that result cancel
  // the preview before it can inspect today's file contents.
  void Promise.resolve()
    .then(() => runPreviewWorker(state, api, tool, epoch))
    .finally(() => {
      if (state.epoch !== epoch) {
        return;
      }

      state.previewRunning = false;

      if (state.queuedPreview !== undefined) {
        queuePreview(state, state.queuedPreview, api, tool);
      }
    });
}

async function runPreviewWorker(
  state: RenderState,
  api: TextEditorPluginApi,
  tool: string,
  epoch: number,
): Promise<void> {
  while (state.epoch === epoch) {
    const request = state.queuedPreview;

    if (request === undefined) {
      return;
    }

    delete state.queuedPreview;
    const controller = new AbortController();
    state.controller = controller;

    try {
      const preview = await api.previewMutation({
        tool,
        input: request.input,
        cwd: request.cwd,
        signal: controller.signal,
      });

      if (state.epoch !== epoch || controller.signal.aborted) {
        return;
      }

      if (preview.kind === "completed") {
        acceptPreview(state, request, preview.resources, performance.now());
      } else if (!hasQueuedPreview(state)) {
        showPreviewFailure(state, preview.reason);
      }
    } catch (error) {
      if (state.epoch !== epoch || controller.signal.aborted) {
        return;
      }

      if (!hasQueuedPreview(state)) {
        showPreviewFailure(state, error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (state.controller === controller) {
        delete state.controller;
      }
    }
  }
}

function hasQueuedPreview(state: RenderState): boolean {
  return state.queuedPreview !== undefined;
}

function acceptPreview(
  state: RenderState,
  request: PreviewRequest,
  resources: readonly TextMutationPreviewResource[],
  now: number,
): void {
  let targetRequest = request;
  let targetResources = resources;
  const queued = state.queuedPreview;

  if (queued?.identity === request.identity) {
    const promoted = extendTypingPreviewResources(resources, request.generated, queued.generated);

    if (promoted !== undefined) {
      targetRequest = queued;
      targetResources = promoted;
      delete state.queuedPreview;
    }
  }

  state.target = {
    identity: targetRequest.identity,
    input: targetRequest.input,
    generated: targetRequest.generated,
    resources: targetResources,
  };
  const typing = state.typing;
  const isRewound = typing?.setTarget(targetRequest.generated, now) ?? false;
  ensureTypingTimer(state);

  if ((isRewound || typing?.hasVisibleText === true) && updateTypingPanel(state)) {
    invalidateState(state);
  }
}

function showPreviewFailure(state: RenderState, reason: string): void {
  const preview = { kind: "failed", reason } as const;
  state.preview = preview;

  if (state.panel !== undefined && state.theme !== undefined) {
    state.panel.setHeader(
      state.stableHeader?.value ??
        renderHeader(
          state.registration,
          state.input ?? {},
          preview,
          state.theme,
          state[TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH],
          state.expanded ?? false,
        ),
      mutationCallDetails(state.registration.name, state.input ?? {}, state.expanded ?? false),
      state.expanded ?? false,
    );
  }
  invalidateState(state);
}

function ensureTypingTimer(state: RenderState): void {
  if (state.timer !== undefined || state.panel === undefined) {
    return;
  }

  state.timer = setInterval(() => {
    const typing = state.typing;
    let isChanged = false;

    if (typing?.advance(performance.now()) === true) {
      isChanged = updateTypingPanel(state);
    }

    if (
      state.pendingResult !== undefined &&
      typing?.caughtUp === true &&
      state.target?.generated === state.latestGenerated
    ) {
      isChanged = finishPendingResult(state) || isChanged;
    }

    if (isChanged) {
      invalidateState(state);
    }
  }, TYPING_FRAME_INTERVAL_MS);
  state.timer.unref();
}

function updateTypingPanel(state: RenderState): boolean {
  const target = state.target;
  const typing = state.typing;
  const component = state.panel;
  const theme = state.theme;

  if (
    target === undefined ||
    typing === undefined ||
    component === undefined ||
    theme === undefined
  ) {
    return false;
  }

  if (!typing.hasVisibleText && target.generated.length > 0) {
    return false;
  }

  const visibleText = typing.visibleText;
  const advanced =
    state.displayedResources === undefined || state.displayedText === undefined
      ? undefined
      : advanceTypingProjectionResources(
          target.resources,
          target.generated,
          state.displayedResources,
          state.displayedText,
          visibleText,
        );
  const resources =
    advanced ??
    preserveCompletedTypingRows(
      state.displayedResources ?? [],
      projectTypingResources(target.resources, target.generated, visibleText),
    );
  state.displayedResources = resources;
  state.displayedText = visibleText;
  const preview = { kind: "completed", resources } as const;
  state.preview = preview;
  state.viewports = freezeMutationViewports(resources);
  component.setPreviewResources(resources);
  component.setHeader(
    state.stableHeader?.value ??
      renderHeader(
        state.registration,
        state.input ?? target.input,
        preview,
        theme,
        state[TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH],
        state.expanded ?? false,
      ),
    mutationCallDetails(
      state.registration.name,
      state.input ?? target.input,
      state.expanded ?? false,
    ),
    state.expanded ?? false,
  );
  return true;
}

function finishPendingResult(state: RenderState): boolean {
  const pending = state.pendingResult;

  if (pending === undefined) {
    return false;
  }

  const resources = resolveMutationResultResources(pending.details, undefined);
  delete state.pendingResult;

  if (resources.length === 0) {
    clearTypingRuntime(state);
    return false;
  }

  applyResultResources(state, resources, pending.expanded, pending.theme);
  return true;
}

function applyResultResources(
  state: RenderState,
  resources: readonly MutationRenderResource[],
  expanded: boolean,
  theme: Theme,
): void {
  const stableResources = preserveCompletedTypingRows(state.displayedResources ?? [], resources);
  const preview = { kind: "completed", resources: stableResources } as const;
  state.preview = preview;
  state.panel?.setHeader(
    state.stableHeader?.value ??
      renderHeader(
        state.registration,
        state.input ?? {},
        preview,
        theme,
        state[TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH],
        expanded,
      ),
    mutationCallDetails(state.registration.name, state.input ?? {}, expanded),
    expanded,
  );
  state.panel?.setResultResources(stableResources);
  const mode = expanded ? "full" : (state.presentation ?? "compact");
  state.panel?.setExpanded(mode === "full");
  state.panel?.setDiffsVisible(mode !== "disabled");
  clearTypingRuntime(state);
}

function cancelPreviewWorker(state: RenderState): void {
  state.epoch = (state.epoch ?? 0) + 1;
  state.controller?.abort();
  delete state.controller;
  delete state.queuedPreview;
  state.previewRunning = false;
}

function clearTypingRuntime(state: RenderState): void {
  if (state.timer !== undefined) {
    clearInterval(state.timer);
    delete state.timer;
  }

  delete state.stableHeader;
  delete state.typing;

  state.releaseAnimationPressure?.();
  delete state.releaseAnimationPressure;
  delete state.target;
  delete state.latestGenerated;
  delete state.displayedResources;
  delete state.displayedText;
  delete state.pendingResult;
  delete state.key;
}

function disposeRenderState(state: RenderState): void {
  cancelPreviewWorker(state);
  clearTypingRuntime(state);
}

function invalidateState(state: RenderState): void {
  if (state.invalidate === undefined || invalidateActiveRenderer(state.invalidate)) {
    return;
  }

  disposeRenderState(state);
}

function invalidateActiveRenderer(invalidate: () => void): boolean {
  try {
    invalidate();
    return true;
  } catch {
    // Session replacement disposes the renderer before pending previews finish.
    return false;
  }
}

function previewIdentity(tool: string, input: Readonly<Record<string, unknown>>): string {
  const field = generatedField(tool);
  return JSON.stringify(Object.fromEntries(Object.entries(input).filter(([key]) => key !== field)));
}

function generatedField(tool: string): string | undefined {
  return tool === "write"
    ? "content"
    : tool === "insert" || tool === "replace"
      ? "text"
      : undefined;
}

function generatedText(tool: string, input: Readonly<Record<string, unknown>>): string | undefined {
  const field = generatedField(tool);
  const value = field === undefined ? undefined : input[field];
  return typeof value === "string" ? value : undefined;
}

function asInput(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function mutationCallDetails(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  expanded: boolean,
): readonly ToolCallHeaderDetail[] {
  if (!expanded) {
    return NO_TOOL_CALL_DETAILS;
  }

  const generated = generatedField(tool);
  return Object.entries(input).map(([label, value]) => {
    const encoded =
      ["path", "file", "target"].includes(label) && value !== null && typeof value === "object"
        ? Array.isArray(value)
          ? `${value.length} returned targets`
          : "result scope"
        : typeof value === "string"
          ? value
          : JSON.stringify(value);
    const exact = typeof encoded === "string" ? encoded : String(value);
    return {
      label,
      value:
        exact.length > MAX_EXPANDED_ARGUMENT_CHARS
          ? `${exact.slice(0, MAX_EXPANDED_ARGUMENT_CHARS)}… (${String(exact.length)} chars${label === generated ? "; full value shown in diff" : ""})`
          : exact,
    };
  });
}

function sourceLabel(value: unknown): string | undefined {
  if (typeof value === "string" && value.startsWith("RESULT#")) return "result scope";
  return (
    stringValue(value) ?? (value !== null && typeof value === "object" ? "result scope" : undefined)
  );
}

function renderHeader(
  registration: RenderRegistration,
  input: Readonly<Record<string, unknown>>,
  preview: MutationRenderOutcome | undefined,
  theme: Theme,
  anchorRenderPatch: ToolCallAnchorRenderPatch | undefined,
  expanded: boolean,
): string {
  const source = registration.source;
  const path = sourceLabel(input[source.field]);
  const previewResources = preview?.kind === "completed" ? preview.resources : [];
  const displayedPath =
    path ??
    (previewResources.length === 1
      ? requiredValue(previewResources[0]).path
      : previewResources.length > 1
        ? `${String(previewResources.length)} files`
        : "");
  const sourceLink =
    path === undefined && previewResources.length === 1
      ? requiredValue(previewResources[0]).link
      : resourceLink(preview, path);
  const targets = (source.targets ?? [])
    .map(({ field }) => ({ field, path: sourceLabel(input[field]) }))
    .filter(
      (target): target is { readonly field: string; readonly path: string } =>
        target.path !== undefined && (target.path === "result scope" || target.path !== path),
    );
  let header = `${theme.fg("toolTitle", theme.bold(registration.displayName ?? registration.name))} ${renderPath(
    displayedPath,
    sourceLink,
    theme,
  )}${renderAnchorRange(registration, source.field, input, anchorRenderPatch, theme, expanded)}`;

  for (const target of targets) {
    header += ` ${theme.fg("muted", "->")} ${renderPath(target.path, resourceLink(preview, target.path), theme)}`;
    header += renderAnchorRange(
      registration,
      target.field,
      input,
      anchorRenderPatch,
      theme,
      expanded,
    );
  }

  return header;
}

function renderAnchorRange(
  registration: AnyTextMutationToolRegistration,
  sourceField: string,
  input: Readonly<Record<string, unknown>>,
  anchorRenderPatch: ToolCallAnchorRenderPatch | undefined,
  theme: Theme,
  expanded: boolean,
): string {
  const anchors = (registration.anchors ?? []).filter(
    (anchor) => anchor.sourceField === sourceField,
  );
  const fields =
    sourceField === registration.source.field && registration.pair !== undefined
      ? registration.pair
      : anchors.slice(0, 2).map(({ field }) => field);
  const renderField = (field: string | undefined): string | undefined => {
    if (field === undefined) {
      return undefined;
    }
    const raw = stringValue(input[field]);
    const state = anchorRenderPatch?.[field];
    // An anchor names a line by content, so the user sees the line number it resolved to.
    if (raw !== undefined && !expanded && isLineAnchor(raw) && state?.kind === "resolved") {
      return singleLine(state.compact);
    }
    if (raw !== undefined) {
      const displayed = singleLine(raw);
      const structured =
        isLineAnchor(raw) ||
        /^(?:CHANGE#[0-9A-F]+|SEARCH#|scope-(?:begin|end)-|begin$|end$)/.test(raw);
      return expanded || structured || displayed.length <= 100
        ? displayed
        : `${displayed.slice(0, 60)}…${displayed.slice(-30)} (${raw.length} chars)`;
    }
    return state?.kind === "resolved"
      ? singleLine(expanded ? state.full : state.compact)
      : undefined;
  };
  if (registration.name === "insert") {
    const before = renderField("before");
    return range(
      before === undefined ? renderField("after") : `before ${before}`,
      undefined,
      theme,
    );
  }
  if (["replace", "delete", "copy", "move"].includes(registration.name)) {
    const target = sourceField !== registration.source.field;
    const at = renderField(target ? "targetAt" : "at");
    if (at !== undefined) return range(at, undefined, theme);
    const after = renderField(target ? "targetAfter" : "after");
    const from =
      after === undefined ? renderField(target ? "targetFrom" : "from") : `after ${after}`;
    const before = renderField(target ? "targetBefore" : "before");
    const through =
      before === undefined ? renderField(target ? "targetThrough" : "through") : `before ${before}`;
    return from === undefined ? range(through, undefined, theme) : range(from, through, theme);
  }
  return range(renderField(fields.at(0)), renderField(fields.at(1)), theme);
}
function resourceLink(
  preview: MutationRenderOutcome | undefined,
  path: string | undefined,
): string | undefined {
  return preview?.kind === "completed"
    ? preview.resources.find((resource) => resource.path === path)?.link
    : undefined;
}

function renderPath(path: string, link: string | undefined, theme: Theme): string {
  if (path.length === 0) {
    return theme.fg("muted", "...");
  }

  const label = theme.underline(theme.fg("accent", path));
  return link === undefined || link.includes("\u{7}") || link.includes("\u{1B}")
    ? label
    : `\u{1B}]8;;${link}\u{7}${label}\u{1B}]8;;\u{7}`;
}

function range(start: string | undefined, end: string | undefined, theme: Theme): string {
  if (start === undefined) {
    return "";
  }

  const value = end === undefined ? start : semanticRange(start, end);
  return `${theme.fg("dim", " · ")}${theme.fg("warning", value)}`;
}

function semanticRange(start: string, end: string): string {
  const startLine = /^line (\d+)$/u.exec(start)?.[1];
  const endLine = /^line (\d+)$/u.exec(end)?.[1];
  return startLine !== undefined && endLine !== undefined
    ? `lines ${startLine}–${endLine}`
    : `${start}–${end}`;
}

function semanticMutationSummary(details: unknown):
  | {
      text: string;
      diffStatuses: readonly MutationDiffStatus[];
      color: "error" | "warning" | "success";
    }
  | undefined {
  if (details === null || typeof details !== "object" || !("metadata" in details)) return undefined;
  const metadata = details.metadata;
  if (metadata === null || typeof metadata !== "object" || !("semanticAction" in metadata))
    return undefined;
  const action = metadata.semanticAction;
  if (
    action === null ||
    typeof action !== "object" ||
    !("kind" in action) ||
    !("ok" in action) ||
    typeof action.ok !== "boolean"
  )
    return undefined;
  const effect =
    "effect" in action &&
    (action.effect === "applied" || action.effect === "not-applied" || action.effect === "unknown")
      ? action.effect
      : action.ok
        ? "applied"
        : "not-applied";
  const error = "error" in action ? action.error : undefined;
  const code =
    error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  if (action.kind === "herdr-message" && !action.ok) {
    if (effect === "not-applied" && code === "HERDR_WAKE_FAILED")
      return { text: "Message not sent · agent could not wake", diffStatuses: [], color: "error" };
    if (effect === "unknown" && code === "HERDR_OUTCOME_UNKNOWN")
      return {
        text: "Message delivery unknown · check the agent before retrying",
        diffStatuses: [],
        color: "warning",
      };
  }
  if (action.kind !== "file-operation" && action.kind !== "direct-mutation") return undefined;
  const cause =
    "postProcessingError" in action
      ? "post-processing failed"
      : action.ok
        ? undefined
        : code === undefined
          ? GENERIC_FAILURE_CAUSE
          : wholeFileFailureCause(code);
  const label =
    effect === "unknown"
      ? `Effects unknown · ${"operation" in action ? String(action.operation) : "file operation"} failed; read ${"operation" in action && action.operation === "delete" ? "the source" : "source and destination"} before retrying`
      : effect === "applied"
        ? "✓ Applied"
        : "✗ Not applied";
  return {
    text: cause === undefined ? label : `${label} · ${cause}`,
    diffStatuses: isDiffStatusContribution(action) ? action.diffStatuses : [],
    color:
      effect === "not-applied"
        ? "error"
        : effect === "unknown" || cause !== undefined
          ? "warning"
          : "success",
  };
}

const GENERIC_FAILURE_CAUSE = "file operation failed";

function mutationDetailsWereTruncated(details: unknown): boolean {
  return (
    details !== null &&
    typeof details === "object" &&
    "mutationDetailsTruncated" in details &&
    details.mutationDetailsTruncated === true
  );
}

function wholeFileFailureCause(code: string): string {
  switch (code) {
    case "missing": {
      return "anchor not found";
    }
    case "ambiguous": {
      return "anchor matches more than once";
    }
    case "invalid": {
      return "anchor is invalid";
    }
    case "stale": {
      return "anchor is stale";
    }
    case "UNSEEN_EDIT_SPAN": {
      return "selection includes too much unread text; read the range or use closer anchors";
    }
    case "STALE_ANCHOR_RANGE": {
      return "line anchors no longer verify the range; select the full span again";
    }
    case "COPIED_LINE_ANCHOR": {
      return "replacement contains a copied line prefix; remove it and retry";
    }
    case "REPLACEMENT_IDENTICAL": {
      return "replacement is identical to the selected text; send the changed text";
    }
    case "EMPTY_SELECTOR": {
      return "a required selector is empty";
    }
    case "OVERLAPPING_EDITS": {
      return "overlaps an earlier edit; read the current text before retrying";
    }
    case "SOURCE_CHANGED": {
      return "newer edits blocked this change; repeat the same edit";
    }
    case "INVALID_REQUEST": {
      return "the request was invalid";
    }
    case "NO_EDITABLE_TEXT": {
      return "this result is read-only; read the source file to edit it";
    }
    case "search-token-selection":
    case "UNSAFE_TOKEN_SELECTION": {
      return "search selected separate tokens, not one phrase";
    }
    case "search-word-hint": {
      return "search matches are separate-word location hints";
    }
    case "RESULT_INPUT_REJECTED": {
      return "result input was rejected";
    }
    case "WRITE_FAILED": {
      return "resource write failed";
    }
    case "POST_WRITE_FAILED": {
      return "post-write processing failed";
    }
    case "APPLY_UNDO_OWNER_CHANGED": {
      return "resource owner changed";
    }
    case "APPLY_UNDO_CLEANUP_FAILED": {
      return "journal cleanup failed";
    }
    case "UNSUPPORTED_SOURCE": {
      return "no file provider for this resource";
    }
    case "UNKNOWN_TARGET": {
      return "SSH target is not configured";
    }
    case "CONNECTION_LOST": {
      return "connection lost";
    }
    case "CONFLICT": {
      return "file changed";
    }
    case "EEXIST": {
      return "target already exists";
    }
    case "ENOENT": {
      return "file was not found";
    }
    case "EACCES":
    case "EPERM": {
      return "permission denied";
    }
    case "FILE_IN_USE": {
      return "file is open in another process";
    }
    case "FILE_READ_ONLY": {
      return "file is read-only";
    }
    case "LOCK_TIMEOUT": {
      return "another operation holds the file";
    }
    case "INVALID_FILE_TYPE": {
      return "a regular file is required";
    }
    case "SAME_FILE": {
      return "source and target are the same file";
    }
    case "TIMEOUT": {
      return "operation timed out";
    }
    case "TRANSFER_STALLED": {
      return "transfer stopped making progress";
    }
    case "CANCELLED": {
      return "operation was canceled";
    }
    default: {
      return GENERIC_FAILURE_CAUSE;
    }
  }
}

function userFacingFailure(
  agentOutput: string,
  details: FileMutationBatchResult | undefined,
): string {
  const causes = new Set(
    details?.results?.flatMap((result) =>
      // Provider reasons can contain private data; decode only public editor failure codes.
      (result.data.errors ?? []).map((error) => {
        if (error.searchHighlightFallback === true) {
          const markers = `${SEARCH_HIGHLIGHT_OPEN} ${SEARCH_HIGHLIGHT_CLOSE}`;
          if (error.code === "ambiguous")
            return `multiple matches after removing Search markers ${markers}`;
          if (error.code === "before-start")
            return `no match after the start selector without Search markers ${markers}`;
          return `no match without Search markers ${markers}`;
        }
        // A provider's own code still names the editor step that failed.
        const cause = wholeFileFailureCause(error.code ?? "");
        return cause === GENERIC_FAILURE_CAUSE && error.stage !== undefined
          ? wholeFileFailureCause(error.stage)
          : cause;
      }),
    ),
  );
  return [
    mutationFailureSummary(agentOutput, details),
    ...[...causes].map((cause) => `Reason: ${cause}`),
    ...(details?.effect === "unknown" ? ["Read the affected resource before retrying."] : []),
  ].join("\n");
}
function mutationFailureSummary(
  agentOutput: string,
  details: FileMutationBatchResult | undefined,
): string {
  const rollbacks =
    details?.results?.flatMap((result) => (result.data.rollback ? [result.data.rollback] : [])) ??
    [];
  if (rollbacks.length > 0) {
    const failed = [...new Set(rollbacks.flatMap((rollback) => rollback.failedSources))];
    const restored = [...new Set(rollbacks.flatMap((rollback) => rollback.restoredSources))];
    if (failed.length === 0 && details?.effect === "unknown")
      return [
        "Effects unknown · edit failed",
        ...(restored.length > 0 ? [`Rolled back: ${restored.join(", ")}`] : []),
      ].join("\n");
    return [
      failed.length === 0 ? "Rolled back · write failed" : "State unknown · rollback failed",
      ...(failed.length > 0 ? [`Unknown: ${failed.join(", ")}`] : []),
      ...(restored.length > 0 ? [`Rolled back: ${restored.join(", ")}`] : []),
    ].join("\n");
  }
  if (details?.effect === "unknown") return "Effects unknown · edit failed";
  if (details?.effect === "applied") return "Saved · post-write step failed";
  if (details?.metadata?.rollback === "restored") return "Rolled back · edit failed";
  // An ambiguity error that offers a way to change every match leads with that step instead.
  const ambiguousCode = details?.results?.some((result) =>
    result.data.errors?.some((error) => error.code === "ambiguous"),
  );
  if (ambiguousCode === true || /\banchor\b[\s\S]*\bis ambiguous\./iu.test(agentOutput)) {
    return "Not changed · selection is ambiguous";
  }
  if (/\banchor\b[\s\S]*\bis stale\./iu.test(agentOutput)) {
    return "Not changed · selection is out of date";
  }
  if (/\banchor\b[\s\S]*\bwas not found\./iu.test(agentOutput)) {
    return "Not changed · selected text was not found";
  }
  if (/\banchor\b[\s\S]*\bis invalid\./iu.test(agentOutput)) {
    return "Not changed · selection is invalid";
  }
  return "Not changed · edit failed";
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
