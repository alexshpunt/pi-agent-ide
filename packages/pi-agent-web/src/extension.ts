import type { Host } from "agent-ide-host";
import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import { READ_API_VERSION, READ_PROTOCOL, type ReadPlugin } from "pi-agent-read/api/read-plugin";
import {
  type ContentHost,
  type ContentTarget,
  type ResourceResolver,
  createContentHost,
} from "pi-agent-resource";

import { webDoctorPlugin } from "#src/doctor-plugin.ts";
import { createWebResolver } from "#src/resolver.ts";

const readTarget = { provider: "web", capability: "read" } satisfies ContentTarget;

/** Build an explicit execution owner's resolver using the existing conversion host. */
export type WebResolverOwner = (host: ContentHost) => ResourceResolver;

export default async function registerWeb(host: Host): Promise<void> {
  await registerWebWithOwner(host);
}

/** Keep ordinary URLs local and route only explicitly scoped web resources to their owner. */
export async function registerWebWithOwner(host: Host, owner?: WebResolverOwner): Promise<void> {
  const readHost = createContentHost(host, readTarget);
  const webResolver = createWebResolver(readHost, { owner: owner?.(readHost) });
  const plugin = {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "web",
    setup(api) {
      api.addResolver({
        example: "https://example.com/page",
        resolver: webResolver,
      });
    },
  } satisfies ReadPlugin;

  await Promise.all([
    connectReadPlugin(host, plugin),
    Promise.resolve(connectDoctorPlugin(host, webDoctorPlugin)),
  ]);
}
