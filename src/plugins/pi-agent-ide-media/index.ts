import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { extractMedia } from "pi-agent-media";
import { connectContentConverter } from "pi-agent-resource";

import {
  lookupMediaCapabilities,
  mediaToolSupport,
  type MediaToolSupport,
  type ModelRouteLike,
} from "./src/capabilities.ts";
import { fitDelivery, MEDIA_LIMITS, receipt, type MediaTool } from "./src/delivery.ts";
import { createMediaMetadataConverter } from "./src/metadata-converter.ts";
import { attachMedia } from "./src/payload.ts";
import { MediaStore, providerCallId } from "./src/store.ts";
import { MEDIA_NAMESPACE, registerMediaTool, type MediaParameters } from "./src/tools.ts";

function routeName(model: ModelRouteLike | undefined): string {
  return model ? `${model.provider}/${model.id}` : "the current model";
}

export default async function registerIdeMedia(pi: ExtensionAPI): Promise<void> {
  const store = new MediaStore(MEDIA_LIMITS.requestBytes);
  /** Nested tool call ID to the call the model made. */
  const roots = new Map<string, string>();
  const exposed = { listen: false, watch: false };
  let route = routeName(undefined);
  /** What the route takes, also when another extension owns a tool name. */
  let routeSupport: MediaToolSupport = mediaToolSupport(undefined);
  let requestBytes = 0;
  let warned = false;

  const converter = createMediaMetadataConverter(() => ({ route, support: routeSupport }));
  for (const provider of ["filesystem", "web"])
    await connectContentConverter(pi, {
      target: { provider, capability: "read" },
      converter,
      priority: 150,
    });

  /**
   * Offer the tools the route can serve. They register once a session runs, not at load: Pi refuses
   * to start when two extensions register the same tool name while loading.
   */
  function applyRoute(ctx: ExtensionContext, model: ExtensionContext["model"]): void {
    route = routeName(model);
    routeSupport = mediaToolSupport(lookupMediaCapabilities(model));
    for (const tool of ["listen", "watch"] as const) {
      if (routeSupport[tool] === exposed[tool] || foreignTool(ctx, tool)) continue;
      registerMediaTool(pi, tool, routeSupport[tool], run);
      exposed[tool] = routeSupport[tool];
    }
  }

  /** Another extension's tool of the same name stays as it is, and the user is told once. */
  function foreignTool(ctx: ExtensionContext, name: string): boolean {
    const foreign = pi
      .getAllTools()
      .find((tool) => tool.name === name && tool.namespace?.name !== MEDIA_NAMESPACE);
    if (!foreign) return false;
    if (!warned) {
      warned = true;
      const message =
        `Agent IDE media: the ${name} tool comes from ${foreign.sourceInfo.path}, so the built-in ` +
        "one is not registered and its routing and limits do not apply. Remove that extension " +
        "(the listen.ts prototype: delete the file) and run /reload.";
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else process.stderr.write(`[pi-agent-ide] ${message}\n`);
    }
    return true;
  }

  function reset(): void {
    store.clear();
    roots.clear();
    requestBytes = 0;
    warned = false;
  }

  pi.on("session_start", (_event, ctx) => {
    reset();
    applyRoute(ctx, ctx.model);
  });
  pi.on("session_shutdown", reset);
  pi.on("model_select", (event, ctx) => applyRoute(ctx, event.model));

  pi.on("before_agent_start", (_event, ctx) => {
    store.dropUnconfirmed();
    applyRoute(ctx, ctx.model);
  });

  pi.on("tool_execution_start", (event) => {
    const parent = event.parentToolCallId;
    if (parent !== undefined) roots.set(event.toolCallId, roots.get(parent) ?? parent);
  });

  pi.on("before_provider_request", (event, ctx) => {
    const attached = attachMedia(
      event.payload,
      (callId) => store.clipsFor(callId),
      lookupMediaCapabilities(ctx.model),
      MEDIA_LIMITS.requestBytes,
    );
    requestBytes = attached.baseBytes;
    store.requested(attached.clips);
    return attached.changed ? attached.payload : undefined;
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") store.accepted();
    else if (
      isContextOverflow(message, ctx.model?.contextWindow) ||
      !isRetryableAssistantError(message)
    )
      store.rejected();
  });

  async function run(
    tool: MediaTool,
    toolCallId: string,
    parameters: MediaParameters,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
  ) {
    const model = ctx.model;
    const capabilities = lookupMediaCapabilities(model);
    const current = routeName(model);
    if (!capabilities || !mediaToolSupport(capabilities)[tool]) {
      const missing = tool === "watch" ? ["Frames", "Audio"] : ["Audio"];
      const text = missing
        .map((kind) => `${kind} not delivered: ${current} cannot receive it from a tool result.`)
        .join("\n");
      return { content: [{ type: "text" as const, text }], details: { route: current } };
    }

    const fps = tool === "watch" ? (parameters.fps ?? MEDIA_LIMITS.watchFps) : undefined;
    const defaultSeconds =
      fps === undefined
        ? MEDIA_LIMITS.audioSeconds
        : Math.min(MEDIA_LIMITS.watchSeconds, MEDIA_LIMITS.frames / fps);
    const extraction = await extractMedia(
      {
        source: parameters.source,
        startSeconds: parameters.start ?? 0,
        durationSeconds: parameters.duration ?? defaultSeconds,
        ...(fps === undefined ? {} : { fps }),
      },
      {
        cwd: ctx.cwd,
        ...(signal === undefined ? {} : { signal }),
        maxDurationSeconds: MEDIA_LIMITS.audioSeconds,
        maxFrames: MEDIA_LIMITS.frames,
        maxFrameEdge: MEDIA_LIMITS.frameEdge,
      },
    );

    // No await from here on: parallel calls must see each other's media.
    const root = roots.get(toolCallId) ?? toolCallId;
    const callId = providerCallId(root);
    const { delivery, media } = fitDelivery({
      tool,
      extraction,
      route: current,
      capabilities,
      room: {
        frames: MEDIA_LIMITS.frames - store.framesFor(callId),
        bytes:
          MEDIA_LIMITS.requestBytes -
          MEDIA_LIMITS.requestMarginBytes -
          requestBytes -
          store.unmeasuredBytes(),
      },
    });
    const text = receipt(delivery);
    if (media) store.add({ callId, label: root === toolCallId ? null : text, media });
    return { content: [{ type: "text" as const, text }], details: delivery };
  }
}
