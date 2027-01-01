import type { Host } from "agent-ide-host";
import { createImageContentConverter, type LoadImageTools } from "pi-agent-image";
import { connectContentConverter } from "pi-agent-resource";

export default async function registerWebImage(
  host: Host,
  loadImageTools: LoadImageTools,
): Promise<void> {
  await connectContentConverter(host, {
    target: { provider: "web", capability: "read" },
    converter: createImageContentConverter(loadImageTools),
    priority: 100,
  });
}
