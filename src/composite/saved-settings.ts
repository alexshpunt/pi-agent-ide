import { unwatchFile, watchFile } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BUILTIN_EXTENSIONS } from "./builtin-extensions.ts";
import {
  configuredFeatureFlags,
  readPiAgentIdeExtensionsConfig,
  resolvePiAgentIdeExtensionsConfigPaths,
  type PiAgentIdeExtensionsConfig,
  type PiAgentIdeExtensionsConfigPaths,
} from "agent-ide-axi/settings/extensions-config";
import type { FeatureFlag } from "./feature-flags.ts";
import { IDE_PRESENTATION_CHANGED } from "./live-presentation.ts";
import type { AgentIdePreference } from "./preferences.ts";
import { pendingReloadChanges } from "./reload-required.ts";
import { IDE_FEATURE_FLAGS_CHANGED } from "agent-ide-axi/core/live-feature-flag";
import {
  SEMANTIC_SETTINGS_CHANGED_EVENT,
  type SemanticSettingsChanged,
} from "#src/semantic/extension.ts";

/** Status-bar key that reports settings saved but not yet applied. */
export const RELOAD_STATUS = "pi-agent-ide-reload";
const POLL_MS = 500;
const SETTLE_MS = 150;

export function reloadStatus(pending: readonly string[]): string | undefined {
  return pending.length ? `Reload required (${pending.length}; see settings)` : undefined;
}

/** Flags that this Pi was started with on its command line; a saved value cannot change them. */
export function cliFlagIds(flags: readonly FeatureFlag[]): Set<string> {
  return new Set(
    flags
      .filter((flag) =>
        process.argv.some((arg) => arg === `--${flag.id}` || arg.startsWith(`--${flag.id}=`)),
      )
      .map((flag) => flag.id),
  );
}

/**
 * Read the saved settings and tell the running modules about them, so that every setting that applies live does so
 * right after a save. Used after /agent-ide-settings saves and when another program, such as Herdr Settings,
 * changes the files.
 */
export async function publishSavedSettings(
  pi: Partial<Pick<ExtensionAPI, "events">>,
  cwd: string,
  paths: PiAgentIdeExtensionsConfigPaths,
  preferences: readonly AgentIdePreference[],
): Promise<PiAgentIdeExtensionsConfig> {
  const effective = await readPiAgentIdeExtensionsConfig(paths);
  for (const preference of preferences) {
    const value = effective.preferences?.[preference.id];
    if (
      value !== undefined &&
      preference.kind === "choice" &&
      !preference.values.some((item) => item.value === value)
    )
      throw new Error(`Saved settings contain an invalid choice: ${preference.id}`);
  }
  pi.events?.emit(IDE_PRESENTATION_CHANGED, { preferences: effective.preferences ?? {} });
  pi.events?.emit(IDE_FEATURE_FLAGS_CHANGED, { flags: configuredFeatureFlags(effective) });
  const refreshes: Promise<void>[] = [];
  pi.events?.emit(SEMANTIC_SETTINGS_CHANGED_EVENT, {
    cwd,
    waitUntil: (promise) => refreshes.push(promise),
  } satisfies SemanticSettingsChanged);
  await Promise.all(refreshes);
  return effective;
}

/**
 * Apply a change that another program made to the settings files while this session runs: the same steps as after a
 * save in /agent-ide-settings, so Herdr Settings and the command agree. Polls the two files; `fs.watch` is not
 * dependable on every filesystem Pi runs on, such as WSL mounts and network folders.
 */
export function watchExternalChanges(
  pi: Partial<Pick<ExtensionAPI, "on" | "events">>,
  flags: readonly FeatureFlag[],
  preferences: readonly AgentIdePreference[],
  running: () => PiAgentIdeExtensionsConfig | undefined,
  remember: (config: PiAgentIdeExtensionsConfig) => void,
): void {
  if (!pi.on) return;
  let stop = (): void => undefined;
  pi.on("session_start", async (_event, ctx) => {
    stop();
    const paths = resolvePiAgentIdeExtensionsConfigPaths(process.env, undefined, ctx.cwd);
    try {
      remember(await readPiAgentIdeExtensionsConfig(paths));
    } catch {
      return; // Invalid files are reported by the loader and by the settings command.
    }
    let timer: NodeJS.Timeout | undefined;
    const apply = async (): Promise<void> => {
      try {
        const effective = await publishSavedSettings(pi, ctx.cwd, paths, preferences);
        const snapshot = running();
        if (snapshot === undefined || !ctx.hasUI) return;
        ctx.ui.setStatus(
          RELOAD_STATUS,
          reloadStatus(
            pendingReloadChanges(
              snapshot,
              effective,
              BUILTIN_EXTENSIONS,
              flags,
              preferences,
              cliFlagIds(flags),
            ),
          ),
        );
      } catch (error) {
        let hasUI: boolean;
        try {
          hasUI = ctx.hasUI;
        } catch {
          stopWatching();
          return;
        }
        if (hasUI) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    };
    const changed = (
      current: { mtimeMs: number; size: number },
      previous: typeof current,
    ): void => {
      if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
      clearTimeout(timer);
      timer = setTimeout(() => void apply(), SETTLE_MS);
      timer.unref();
    };
    const files = [paths.globalPath, paths.projectPath];
    for (const file of files) watchFile(file, { interval: POLL_MS, persistent: false }, changed);
    // SDK hosts may dispose a session without delivering session_shutdown.
    const checkContext = setInterval(() => {
      try {
        void ctx.hasUI;
      } catch {
        stopWatching();
      }
    }, POLL_MS);
    checkContext.unref();
    const stopWatching = () => {
      clearTimeout(timer);
      clearInterval(checkContext);
      for (const file of files) unwatchFile(file, changed);
      if (stop === stopWatching) stop = () => undefined;
    };
    stop = stopWatching;
  });
  pi.on("session_shutdown", () => stop());
}
