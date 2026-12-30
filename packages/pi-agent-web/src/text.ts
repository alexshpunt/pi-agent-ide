import type { Host } from "agent-ide-host";
import { connectContentConverter, type ContentConverterRegistration } from "pi-agent-resource";
import { createTextContentConverter } from "pi-agent-text";

const registration = {
  target: { provider: "web", capability: "read" },
  converter: createTextContentConverter(),
  priority: 300,
} satisfies ContentConverterRegistration;

export default async function registerWebText(host: Host): Promise<void> {
  await connectContentConverter(host, registration);
}
