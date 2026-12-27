import { DEFAULT_TYPESCRIPT_MAX_INSTANCES } from "#src/plugins/pi-agent-ide-lsp/src/lsp/server-limits.ts";

/** One user-facing Agent IDE preference rendered in the Settings UI. */
interface AgentIdePreferenceBase {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly default: string;
  readonly group: "features" | "ui";
}

export type AgentIdePreference =
  | (AgentIdePreferenceBase & {
      readonly kind: "choice";
      readonly values: readonly { readonly value: string; readonly label: string }[];
    })
  | (AgentIdePreferenceBase & { readonly kind: "text"; readonly placeholder?: string });

function presentationPreference(id: string, name: string, description: string): AgentIdePreference {
  return {
    kind: "choice",
    id,
    name,
    description,
    default: "compact",
    group: "ui",
    values: [
      { value: "full", label: "Full" },
      { value: "compact", label: "Compact" },
      { value: "disabled", label: "Disabled" },
    ],
  };
}

/** Registered presentation preferences. */
export const AGENT_IDE_PREFERENCES: readonly AgentIdePreference[] = [
  {
    kind: "choice",
    id: "search.semantic.engine",
    name: "Semantic search engine",
    description: "Choose the engine used by /semantic-index and semantic_search.",
    default: "colgrep",
    group: "features",
    values: [
      { value: "colgrep", label: "ColGREP" },
      { value: "vera", label: "Vera" },
    ],
  },
  {
    kind: "choice",
    id: "ui.codemode",
    name: "Show tool results from Codemode",
    description:
      "Show extra Agent IDE result panels using each tool's presentation setting. Off hides successful panels; errors stay visible. Codemode's own output and other tools are unchanged.",
    default: "off",
    group: "ui",
    values: [
      { value: "off", label: "Off" },
      { value: "on", label: "On" },
    ],
  },
  presentationPreference(
    "ui.diffs",
    "Diffs",
    "Choose how mutation and comparison diffs are displayed.",
  ),
  presentationPreference("ui.read", "Read", "Choose how Read calls and results are displayed."),
  presentationPreference(
    "ui.search",
    "Search",
    "Choose how Search calls and results are displayed.",
  ),
  presentationPreference(
    "ui.terminal",
    "Terminal",
    "Choose how shell commands and terminal output are displayed.",
  ),
  {
    kind: "choice",
    id: "processes.activity",
    name: "Active Agent IDE processes",
    description:
      "Choose detailed process cards, a compact active count, or no persistent Agent IDE process UI.",
    default: "detailed",
    group: "ui",
    values: [
      { value: "detailed", label: "Detailed cards" },
      { value: "compact", label: "Compact count" },
      { value: "off", label: "Off" },
    ],
  },
  {
    kind: "text",
    id: "lsp.idle-timeout",
    name: "Language server idle timeout",
    description:
      "Minutes before an idle session releases a language server. A shared server can linger for the same time after its last session releases it. Use a positive number.",
    default: "1.5",
    group: "features",
    placeholder: "1.5",
  },
  {
    kind: "text",
    id: "lsp.rust-analyzer.max-instances",
    name: "rust-analyzer instances per machine",
    description:
      "Most rust-analyzer servers that run at once across all Pi sessions on this machine. Starting another stops the least recently used idle one; if all are busy, the request waits briefly. Use a whole number; 0 means no limit.",
    default: "2",
    group: "features",
    placeholder: "2",
  },
  {
    kind: "text",
    id: "lsp.rust-analyzer.idle-timeout",
    name: "rust-analyzer idle timeout",
    description:
      "Minutes without requests, in total, before rust-analyzer stops. It replaces the language server idle timeout for rust-analyzer. Use a positive number.",
    default: "5",
    group: "features",
    placeholder: "5",
  },
  {
    kind: "text",
    id: "lsp.typescript.max-instances",
    name: "TypeScript servers per machine",
    description:
      "Most TypeScript language servers (TypeScript, JavaScript and Vue) that run at once across all Pi sessions on this machine. A server counts as in use for the language server idle timeout after its last request. When all are in use, an edit in one more project gets a message instead of diagnostics, while a request of the lsp tool stops a server that no request is using, or waits briefly. Use a whole number; 0 means no limit.",
    default: DEFAULT_TYPESCRIPT_MAX_INSTANCES,
    group: "features",
    placeholder: DEFAULT_TYPESCRIPT_MAX_INSTANCES,
  },
  {
    kind: "text",
    id: "lsp.low-memory-threshold",
    name: "Language server low-memory threshold",
    description:
      "Gigabytes of available system memory below which idle language servers stop, least recently used first. A TypeScript server is not idle until it was unused for the language server idle timeout. Use a number; 0 turns it off.",
    default: "3",
    group: "features",
    placeholder: "3",
  },
  {
    kind: "text",
    id: "lsp.restart-above-memory",
    name: "Language server restart memory",
    description:
      "Gigabytes of memory above which a language server, with its child processes, is stopped and started again by the next request. Use a number; 0 turns it off.",
    default: "8",
    group: "features",
    placeholder: "8",
  },
];
