import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  connectResultImages,
  connectResultTargets,
  UnsupportedContentError,
} from "pi-agent-resource";
import { NoTextTargetError } from "./file-result-targets.ts";
import { FileWriteObservations } from "./file-write-observations.ts";
import { setMutationSnapshotReader } from "./mutation-result-targets.ts";
import { registerTextEditOrigins } from "./text-edit-origin.ts";
import { compactMutationReceipt } from "./mutation-result/compact-receipt.ts";
import type { FileMutationBatchResult } from "./mutation-result/file-mutation-result.ts";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadPluginApi,
} from "pi-agent-read/api/plugin-protocol";

import {
  clearLastResolvedResource,
  getLastResolvedResource,
  rememberLastResolvedResource,
} from "#src/api/last-resolved-resource.ts";
import {
  isTextEditorPluginRegistrationRequest,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_CORE_READY_EVENT,
  TEXT_EDITOR_PLUGIN_REGISTER_EVENT,
  TEXT_EDITOR_PROTOCOL,
} from "#src/api/plugin-protocol.ts";
import {
  isTextPostEditHandlerRegistrationRequest,
  TEXT_EDITOR_POST_EDIT_REGISTER_EVENT,
} from "#src/api/post-edit.ts";
import { setTextAnchorRecoveryReader } from "#src/core/text-anchor-recovery.ts";
import { setTextEditBatchRenderArgumentSink } from "#src/core/text-edit-batch-registrar.ts";
import { createTextEditorCore } from "#src/core/text-editor-core.ts";
import { createResultTargetAnchors } from "#src/core/result-target-anchors.ts";
import { createReadFragmentResolver } from "#src/core/read-fragment-resolver.ts";
import { createTextTool } from "#src/core/text-mutation.ts";
import { declareScriptFunction } from "#src/api/codemode-script.ts";
import { EDITING_GUIDELINES } from "#src/core/editing-guidelines.ts";
import { registerDiff } from "#src/core/diff-tool.ts";
import { withEditFunction } from "#src/edit/edit-script.ts";
import { createEditTool, editMutationTool, planScriptEdit } from "#src/edit/edit-tool.ts";
import { ToolCallInterceptionRenderStore } from "#src/core/tool-call-interceptor/rendering.ts";
import { registerToolCallAnnotationSink } from "pi-agent-text-editor/api/tool-call-interceptor";

export default async function registerTextEditorCore(
  pi: ExtensionAPI,
): Promise<ReturnType<typeof createTextEditorCore>> {
  const interceptionRendering = new ToolCallInterceptionRenderStore();
  const connectInterceptionRendering = () => {
    clearLastResolvedResource(pi);
    registerToolCallAnnotationSink(pi, interceptionRendering.annotate);
  };
  connectInterceptionRendering();
  pi.on("session_start", connectInterceptionRendering);
  pi.on("session_shutdown", () => {
    clearLastResolvedResource(pi);
    registerToolCallAnnotationSink(pi);
    interceptionRendering.clear();
  });
  const observations = new FileWriteObservations(pi);
  const resultTargets = connectResultTargets(pi);
  const resultImages = connectResultImages(pi);
  const mutationTools = new Set<string>();
  const core = createTextEditorCore(
    (registration, editor) => {
      mutationTools.add(registration.name);
      const tool = createTextTool(
        editor,
        registration,
        interceptionRendering,
        () => getLastResolvedResource(pi)?.source,
        resultTargets,
        pi.events,
        resultImages,
        observations,
      );
      pi.registerTool(
        registration.name === editMutationTool.name ? createEditTool(editor, tool) : tool,
      );
    },
    resultTargets,
    {
      checkSpan: observations.checkSpan.bind(observations),
    },
  );
  pi.on("before_agent_start", (event) => {
    // With Codemode the model edits files through `edit`, which needs no guidelines.
    const enabled =
      !pi.getActiveTools().includes("codemode") &&
      pi
        .getAllTools()
        .some(
          (tool) =>
            tool.name !== editMutationTool.name &&
            mutationTools.has(tool.name) &&
            tool.exposure !== "hidden",
        );
    event.systemPromptOptions.sections.ide_editing = enabled ? EDITING_GUIDELINES.join("\n") : "";
  });
  declareScriptFunction(pi, editMutationTool.name);
  registerTextEditOrigins(pi, core);
  setTextEditBatchRenderArgumentSink(core, interceptionRendering.resolveArguments);
  core.onDidEdit((completion) => observations.saved(completion));
  core.onDidEdit((completion) => {
    // A final formatting pass must not retire fresh mutation spans when it left the text unchanged.
    const before = completion.beforePostProcessing ?? completion.before;
    resultTargets.refresh(
      completion.resourceSource,
      completion.cwd,
      before.content !== completion.after.content,
    );
  });
  await core.registerPlugin({
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "result-targets",
    setup(api) {
      api.addAnchorResolver(createResultTargetAnchors(resultTargets));
    },
  });
  await core.registerPlugin({
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "script-edit",
    setup(api) {
      api.addMutationTool(editMutationTool);
      api.tool(editMutationTool.name).addHandler({
        stage: "text-pre-edit",
        // Each call writes at once: a pending batch would hide a stale file from the function.
        when: () => true,
        handler: (state) => planScriptEdit(state, observations),
      });
    },
  });
  pi.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (pi.getAllTools().some(({ name, exposure }) => name === "edit" && exposure !== "hidden"))
      event.input.code = withEditFunction(event.input.code);
  });
  pi.on("tool_result", (event) => {
    rememberLastResolvedResource(pi, event.details);

    if (!mutationTools.has(event.toolName)) return;
    const isError = isFailedTextMutationResult(event.details);
    const details = event.details as FileMutationBatchResult | undefined;
    if (details && Array.isArray(details.results)) {
      const persist = core.getToolRenderer(event.toolName)?.persistResult ?? compactMutationReceipt;
      return { details: persist(details), ...(isError ? { isError: true } : {}) };
    }
    if (isError) return { isError: true };
  });
  pi.on("message_end", async ({ message }, context) => {
    if (message.role === "toolResult" && message.toolName !== "write")
      await observations.presented(message.content, context.cwd);
  });
  let readApi: ReadPluginApi | undefined;
  await connectReadPlugin(pi, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "text-anchor-recovery",
    setup(api): void {
      readApi = api;
      api.addTargetResolver({ resolver: core.textTargetResolver() });
      api.addFragmentResolver(createReadFragmentResolver(core));

      api.describe({
        path: "path#anchor — text around a returned anchor, e.g. notes.txt#K7M2QX4; SEARCH#… and RESULT#… go in as they are.",
        offset: "For an anchor or result selection, counts from its line.",
        limit: "For a selection, per selected window.",
      });
    },
  });
  setMutationSnapshotReader(core, async (source, cwd, signal) => {
    if (readApi === undefined) throw Error("Mutation targets require pi-agent-read.");
    const result = await readApi.read({ path: source }, { cwd, signal }, "script");
    if (result.details.failure?.cause instanceof UnsupportedContentError)
      throw new NoTextTargetError();
    if (result.isError || result.script?.kind !== "text" || result.script.target === undefined)
      throw Error("Saved resource did not provide guarded text authority.");
    const selected = resultTargets.resolve(result.script.target, cwd);
    const target = selected.targets[0];
    if (!selected.complete || selected.targets.length !== 1 || target === undefined)
      throw Error("Saved resource did not provide one complete source snapshot.");
    return target;
  });
  setTextAnchorRecoveryReader(core, (request, context) => {
    if (readApi === undefined) {
      throw new Error("Text anchor recovery requires pi-agent-read");
    }

    // Recovery context teaches the agent a fresh anchor, so it must carry anchors.
    return readApi.read({ ...request, views: ["anchors"] }, context);
  });

  const unsubscribeRegistration = pi.events.on(TEXT_EDITOR_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isTextEditorPluginRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor plugin registration request");
    }

    request.accept(core.registerPlugin(request.plugin));
  });
  pi.on("session_shutdown", unsubscribeRegistration);
  const unsubscribePostEdit = pi.events.on(TEXT_EDITOR_POST_EDIT_REGISTER_EVENT, (request) => {
    if (!isTextPostEditHandlerRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor post-edit handler registration request");
    }

    request.accept(core.registerPostEditHandler(request.registration));
  });
  pi.on("session_shutdown", unsubscribePostEdit);
  pi.events.emit(TEXT_EDITOR_CORE_READY_EVENT, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
  });

  await core.waitForPendingPlugins();
  registerDiff(pi, core, () => readApi);
  return core;
}

function isFailedTextMutationResult(details: unknown): boolean {
  if (!isRecord(details)) {
    return false;
  }

  const recovery = details.batchRecovery;

  if (isRecord(recovery) && typeof recovery.state === "string" && recovery.state !== "completed") {
    return true;
  }

  const semanticAction = isRecord(details.metadata) ? details.metadata.semanticAction : undefined;
  if (isRecord(semanticAction) && semanticAction.ok === false) return true;

  const results = details.results;
  return (
    Array.isArray(results) &&
    results.some((result) => {
      if (!isRecord(result)) {
        return false;
      }

      const data = isRecord(result.data) ? result.data : result;
      return data.ok === false;
    })
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
