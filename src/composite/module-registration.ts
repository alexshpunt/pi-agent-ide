import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Problem } from "pi-problem-report";
import type { GuardOwner } from "./problem-reports.ts";
import type { ModuleContext } from "agent-ide-axi/module-context";
import type { BuiltinExtension } from "./selection.ts";
import { failedOnStaleManifest } from "./stale-package.ts";

/**
 * Register built-ins in order. A module that throws is reported and switched off: its hooks stop
 * running and its tools refuse to run. Modules that depend on it are skipped; the others load.
 * Returns the IDs of modules that did not load.
 */
export async function registerBuiltinModules<TApi extends ExtensionAPI>(
  modules: readonly BuiltinExtension[],
  api: TApi,
  context: ModuleContext,
  problems: {
    guard(api: TApi, owner: GuardOwner): TApi;
    report(problem: Problem): void;
  },
): Promise<ReadonlySet<string>> {
  const failed = new Set<string>();
  for (const module of modules) {
    if (module.dependencies.some((dependency) => failed.has(dependency))) {
      failed.add(module.id);
      continue;
    }
    let disabled = false;
    try {
      await module.register(
        problems.guard(api, { id: module.id, disabled: () => disabled }),
        context,
      );
    } catch (error) {
      disabled = true;
      failed.add(module.id);
      const dependents = dependentsOf(modules, module.id).map((item) => item.name ?? item.id);
      const missing = missingPackage(error);
      const remaining = `The other Pi Agent IDE modules keep working${
        dependents.length > 0 ? `, except ${dependents.join(", ")}, which need it` : ""
      }.`;
      problems.report({
        summary: `${module.name ?? module.id} module failed to load`,
        error,
        ...(missing ? { displayError: `Missing dependency: ${missing}` } : {}),
        context: [`Module: ${module.id}`, ...(missing ? [`Missing dependency: ${missing}`] : [])],
        consequence: missing
          ? `${remaining} The pi-agent-ide installation may be incomplete. Reinstall the package and restart Pi.`
          : failedOnStaleManifest(error)
            ? `${remaining} A package was updated while Pi was running. Restart Pi to load this module.`
            : `${remaining} Please report this so it can be fixed:`,
      });
    }
  }
  return failed;
}

/** Recognize Node's missing bare-package errors, not missing local files or unrelated failures. */
function missingPackage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const candidate = error as { code?: unknown; message?: unknown };
  if (candidate.code !== "MODULE_NOT_FOUND" && candidate.code !== "ERR_MODULE_NOT_FOUND")
    return undefined;
  if (typeof candidate.message !== "string") return undefined;
  const name = /^Cannot find (?:module|package) ['"]([^'"]+)['"]/u.exec(candidate.message)?.[1];
  if (!name || name.startsWith(".") || name.startsWith("/") || /[:\\]/u.test(name))
    return undefined;
  return name;
}

/** Modules that need `id`, directly or through another module. */
function dependentsOf(modules: readonly BuiltinExtension[], id: string): BuiltinExtension[] {
  const needed = new Set([id]);
  const dependents: BuiltinExtension[] = [];
  for (const module of modules) {
    if (
      !needed.has(module.id) &&
      module.dependencies.some((dependency) => needed.has(dependency))
    ) {
      needed.add(module.id);
      dependents.push(module);
    }
  }
  return dependents;
}
