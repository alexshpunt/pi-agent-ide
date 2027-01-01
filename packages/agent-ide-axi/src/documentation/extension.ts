import type { Host } from "agent-ide-host";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import { READ_API_VERSION, READ_PROTOCOL } from "pi-agent-read/api/read-plugin";
import { writePromptSection } from "pi-agent-documentation";
import {
  DOCUMENTATION_API_VERSION,
  DOCUMENTATION_PROTOCOL,
  DOCUMENTATION_READY_EVENT,
  DOCUMENTATION_REGISTER_EVENT,
  type AgentDocumentation,
} from "#src/api/documentation.ts";
import { AgentDocumentationRegistry } from "./registry.ts";

interface RegistrationRequest {
  readonly documents: readonly AgentDocumentation[];
}

/** Makes packaged guides readable at docs: and lists them in the system prompt. A guide never comes by itself. */
export default async function registerDocumentation(
  host: Host,
  section = "ide_documentation",
): Promise<void> {
  const registry = new AgentDocumentationRegistry();
  const unsubscribe = host.events.on(DOCUMENTATION_REGISTER_EVENT, (value) => {
    if (!isRegistrationRequest(value)) throw new Error("Invalid agent documentation registration");
    registry.register(value.documents);
  });
  host.on("session_shutdown", unsubscribe);
  host.on("before_agent_start", (event) => {
    writePromptSection(
      event.systemPromptOptions,
      section,
      renderPromptGuideline(registry.list()) ?? "",
    );
  });

  await connectReadPlugin(host, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "agent-documentation",
    setup(api) {
      api.addResolver({
        // The guides are registered after this.
        get example() {
          const [first] = registry.list();
          return first === undefined ? "docs:" : `docs:${first.id}`;
        },
        help: "docs:",
        resolver: {
          id: "agent-documentation",
          tryResolve(source) {
            if (!source.startsWith("docs:"))
              return Promise.resolve({ kind: "not-handled" as const });
            const id = source.slice("docs:".length);
            const document = id.length === 0 ? undefined : registry.get(id);
            const markdown = id.length === 0 ? renderListing(registry.list()) : document?.markdown;
            if (markdown === undefined) {
              return Promise.resolve({
                kind: "failed" as const,
                error: new Error(`Unknown documentation ID: ${id}`),
              });
            }
            return Promise.resolve({
              kind: "resolved" as const,
              resource: {
                source,
                read: () => Promise.resolve([{ type: "text" as const, text: markdown }]),
              },
            });
          },
        },
      });
    },
  });

  host.events.emit(DOCUMENTATION_READY_EVENT, {
    protocol: DOCUMENTATION_PROTOCOL,
    apiVersion: DOCUMENTATION_API_VERSION,
  });
}

function renderListing(documents: readonly AgentDocumentation[]): string {
  if (documents.length === 0) return "No agent documentation is currently available.";
  return [
    "# Available agent documentation",
    "",
    ...documents.map((doc) => `- \`${doc.id}\` — ${doc.description}`),
  ].join("\n");
}

function renderPromptGuideline(documents: readonly AgentDocumentation[]): string | undefined {
  if (documents.length === 0) return undefined;
  return [
    "Guides, as docs:<id> for read:",
    ...documents.map((document) => `  - ${document.id} — ${document.description}`),
  ].join("\n");
}

function isRegistrationRequest(value: unknown): value is RegistrationRequest {
  return isRecord(value) && Array.isArray(value.documents);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
