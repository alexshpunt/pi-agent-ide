/** The public surface of the agent data integration: what the domain layers and providers import. */
export * from "./config.ts";
export * from "./errors.ts";
export * from "./identifiers.ts";
export * from "./local/index.ts";
export * from "./providers.ts";
export * from "./resolve.ts";
export {
  applyChanges,
  type ChangeOptions,
  type ChangeResult,
  type FileChange,
} from "./storage/change-set.ts";
