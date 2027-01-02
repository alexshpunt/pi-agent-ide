/** The part of the plugin API of OpenCode that this plugin uses. Its package `@opencode/plugin` has all types. */
export interface PluginContext {
  /** The folder that is open. */
  readonly location: { readonly directory: string };
  readonly tool: {
    transform(change: (tools: ToolEditor) => void): Promise<unknown>;
  };
  readonly session: {
    /** Gives the text to the agent, and starts a turn when none runs. The user sees only the description. */
    synthetic(message: {
      readonly sessionID: string;
      readonly text: string;
      readonly description: string;
    }): Promise<unknown>;
  };
}

export interface ToolEditor {
  list(): readonly (Pick<OpenCodeTool, "name"> & {
    readonly id: string;
    readonly options?: ToolOptions;
  })[];
  add(tool: OpenCodeTool): void;
  update(id: string, change: (tool: { options?: ToolOptions }) => void): void;
  remove(id: string): void;
}

export interface ToolOptions {
  /** Comes first in the ID. */
  readonly namespace?: string;
  /** With `false`, the model calls the tool directly. Otherwise only a script in `execute` can. */
  readonly codemode?: unknown;
}

export interface OpenCodeTool {
  readonly name: string;
  readonly description: string;
  /** A JSON schema. */
  readonly input: object;
  readonly options: ToolOptions;
  execute(
    input: unknown,
    context: { readonly sessionID: string; readonly signal: AbortSignal },
  ): Promise<{ readonly content: readonly ToolContent[] }>;
}

export type ToolContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly uri: string; readonly mime: string };

export interface OpenCodePlugin {
  readonly id: string;
  setup(context: PluginContext): Promise<(() => void) | undefined>;
}
