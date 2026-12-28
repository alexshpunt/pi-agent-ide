import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadPlugin,
} from "pi-agent-read/api/plugin-protocol";
import { createReadResultRenderer } from "pi-agent-read/api/rendering";
import {
  type ContentHost,
  type ContentTarget,
  type ResourceResolver,
  createContentHost,
  renderContentDescription,
} from "pi-agent-resource";

import { webDoctorPlugin } from "#src/doctor-plugin.ts";
import { createWebResolver } from "#src/resolver.ts";

const readTarget = { provider: "web", capability: "read" } satisfies ContentTarget;
const renderWebResult = createReadResultRenderer({ kind: "markdown", label: "WEB" });

/** Build an explicit execution owner's resolver using the existing conversion host. */
export type WebResolverOwner = (host: ContentHost) => ResourceResolver;

export default async function registerWeb(pi: ExtensionAPI): Promise<void> {
  await registerWebWithOwner(pi);
}

/** Keep ordinary URLs local and route only explicitly scoped web resources to their owner. */
export async function registerWebWithOwner(
  pi: ExtensionAPI,
  owner?: WebResolverOwner,
): Promise<void> {
  const readHost = createContentHost(pi, readTarget);
  const webResolver = createWebResolver(readHost, { owner: owner?.(readHost) });
  const plugin = {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "web",
    setup(api) {
      api.addHandler({
        stage: "pre-read",
        handler(context) {
          const source = context.request.path;
          if (
            source === undefined ||
            !/^(?:https?:\/\/|web:ssh:\/\/)/iu.test(source) ||
            !context.request.views?.some((view) => /^(?:image|sequence)(?::|$)/u.test(view))
          )
            return { kind: "continue", context };
          // Do not silently substitute page text for an explicitly requested screenshot.
          const message =
            "Website image and sequence views are not supported. Omit these views to read website content.";
          return {
            kind: "return",
            result: {
              content: [{ type: "text", text: message }],
              details: {
                source,
                resolvedBy: "web",
                failure: { code: "UNSUPPORTED_CAPABILITY", source, resolverId: "web", message },
              },
              isError: true,
            },
          };
        },
      });
      api.addResolver({
        resolver: webResolver,
        renderResult: renderWebResult,
        preserveTruncatedOutput: true,
      });
      api.describe({
        path: () =>
          renderContentDescription(
            owner
              ? "HTTP(S) URL — fetched locally; web:ssh://<target>/https://… — fetched on that SSH target."
              : "HTTP(S) URL — remote content.",
            readHost.listDescriptions(),
          ),
      });
    },
  } satisfies ReadPlugin;

  await Promise.all([
    connectReadPlugin(pi, plugin),
    Promise.resolve(connectDoctorPlugin(pi, webDoctorPlugin)),
  ]);
}
