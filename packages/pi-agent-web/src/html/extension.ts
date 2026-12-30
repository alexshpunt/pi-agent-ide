import type { Host } from "agent-ide-host";
import { connectContentConverter, type ContentConverterRegistration } from "pi-agent-resource";

import { createHtmlContentConverter } from "./html-converter.ts";

const registration = {
  target: { provider: "web", capability: "read" },
  converter: createHtmlContentConverter(),
  priority: 200,
} satisfies ContentConverterRegistration;

export default async function registerWebHtml(host: Host): Promise<void> {
  await connectContentConverter(host, registration);
}
