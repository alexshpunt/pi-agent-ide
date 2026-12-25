import path from "node:path";

import { diagnosticLogPath } from "#src/api/diagnostic-log.ts";

import { runContributedChecks, runContributedSetupChecks } from "./core.ts";
import { discoverRecipeCandidates, selectSuggestedRecipes } from "./discovery.ts";
import { collectProjectFiles, detectProjectLanguages } from "./inventory.ts";

import type {
  DoctorFinding,
  DoctorSetupAction,
  DoctorToolSelection,
  DoctorWorkspace,
} from "#src/api/doctor.ts";
import type { DoctorSnapshot } from "./core.ts";
import type { RecipeCandidate } from "./discovery.ts";

function assertWorkspace(cwd: string, workspace?: DoctorWorkspace): void {
  if ((cwd.includes("://") && !workspace) || (workspace && workspace.source !== cwd))
    throw Object.assign(new Error(`Doctor requires the owner of ${cwd}`), {
      code: "UNSUPPORTED_SOURCE",
    });
}
export interface DoctorSection {
  readonly title: string;
  readonly pluginId: string;
  readonly findings: readonly DoctorFinding[];
}

export interface DoctorSetupRun {
  readonly cwd: string;
  readonly files: readonly string[];
  readonly detectedLanguages: ReadonlyMap<string, readonly string[]>;
  readonly candidates: readonly RecipeCandidate[];
  readonly suggestions: readonly RecipeCandidate[];
  readonly selections: readonly (DoctorToolSelection & { readonly pluginId: string })[];
  readonly actions: readonly (DoctorSetupAction & { readonly pluginId: string })[];
}

export interface DoctorRun extends DoctorSetupRun {
  readonly sections: readonly DoctorSection[];
}

/** Runs the lightweight setup inspection used by startup guidance. */
export async function inspectDoctorSetup(
  snapshot: DoctorSnapshot,
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  workspace?: DoctorWorkspace,
): Promise<DoctorSetupRun> {
  signal?.throwIfAborted();
  assertWorkspace(cwd, workspace);
  const files = workspace ? await workspace.files(signal) : await collectProjectFiles(cwd, signal);
  signal?.throwIfAborted();
  const detectedLanguages = detectProjectLanguages(
    files,
    snapshot.languages.map((entry) => entry.value),
    workspace?.platform,
  );
  const detectedLanguageIds = new Set(detectedLanguages.keys());
  const context = {
    cwd,
    files,
    detectedLanguageIds,
    detectedLanguages,
    env: workspace ? { ...workspace.toolPaths } : environment,
    signal,
    workspace,
  };
  const [candidates, setup] = await Promise.all([
    discoverRecipeCandidates(
      cwd,
      detectedLanguageIds,
      snapshot.recipes,
      workspace ? { ...workspace.toolPaths } : environment,
      signal,
      workspace,
    ),
    runContributedSetupChecks(snapshot, context),
  ]);

  signal?.throwIfAborted();
  const missingActions = new Map<string, DoctorSetupAction & { readonly pluginId: string }>();
  for (const language of detectedLanguageIds) {
    for (const kind of ["formatter", "linter", "lsp"] as const) {
      if (
        setup.selections.some(
          (selection) => selection.languageId === language && selection.kind === kind,
        )
      )
        continue;
      const relevant = candidates.filter(
        (candidate) =>
          candidate.recipe.kind === kind && candidate.recipe.languages.includes(language),
      );
      const nativeScore = (candidate: RecipeCandidate) =>
        candidate.score - (candidate.executable === undefined ? 0 : 3);
      const bestScore = Math.max(1, ...relevant.map(nativeScore));
      for (const candidate of relevant) {
        if (
          candidate.executable !== undefined ||
          nativeScore(candidate) !== bestScore ||
          bestScore <= 1
        )
          continue;
        const id = `${kind}-${candidate.recipe.id}-unavailable`;
        missingActions.set(id, {
          id,
          pluginId: candidate.pluginId,
          message: `Native project setup selects ${candidate.recipe.id}, but its executable is unavailable. Install ${candidate.recipe.executables.join(" or ")} and run Doctor again.`,
        });
      }
    }
  }
  return {
    cwd,
    files,
    detectedLanguages,
    candidates,
    selections: setup.selections,
    actions: [...setup.actions, ...missingActions.values()],
    suggestions: selectSuggestedRecipes(candidates, detectedLanguageIds, setup.selections),
  };
}

/** Runs one deterministic full doctor inspection from the current contribution snapshot. */
export async function runDoctor(
  snapshot: DoctorSnapshot,
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  workspace?: DoctorWorkspace,
): Promise<DoctorRun> {
  const setup = await inspectDoctorSetup(snapshot, cwd, environment, signal, workspace);
  const detectedLanguageIds = new Set(setup.detectedLanguages.keys());
  const context = {
    cwd,
    files: setup.files,
    detectedLanguageIds,
    detectedLanguages: setup.detectedLanguages,
    env: workspace ? { ...workspace.toolPaths } : environment,
    signal,
    workspace,
  };
  const checks = await runContributedChecks(snapshot, context);
  signal?.throwIfAborted();
  const projectFindings: DoctorFinding[] = [
    { status: "pass", message: `Project: ${cwd}` },
    setup.files.length > 0
      ? { status: "pass", message: `${setup.files.length} project files inspected` }
      : { status: "warn", message: "No project files found" },
    detectedLanguageIds.size > 0
      ? { status: "pass", message: `Detected: ${[...detectedLanguageIds].join(", ")}` }
      : { status: "warn", message: "No registered project languages detected" },
  ];
  return {
    ...setup,
    actions: [
      ...setup.actions,
      ...checks.flatMap(({ pluginId, findings }) =>
        findings.flatMap(({ setupAction }) => (setupAction ? [{ ...setupAction, pluginId }] : [])),
      ),
    ],
    sections: [{ title: "Project", pluginId: "doctor", findings: projectFindings }, ...checks],
  };
}

/**
Renders a redacted doctor report for the transcript and agent.
*/
export function formatDoctorReport(run: DoctorRun): string {
  const lines = ["Agent IDE doctor", ""];

  for (const section of run.sections) {
    lines.push(`${section.title} (${section.pluginId})`);

    for (const finding of section.findings) {
      lines.push(`  ${finding.status.toUpperCase().padEnd(4)}  ${finding.message}`);

      if (finding.detail !== undefined) {
        lines.push(`        \`${finding.detail}\``);
      }
    }

    lines.push("");
  }

  if (run.actions.length > 0) {
    lines.push("Setup needs attention");

    for (const action of run.actions) {
      lines.push(`  ${action.message} [${action.pluginId}]`);
    }

    lines.push("");
  }

  if (run.suggestions.length > 0) {
    lines.push("Suggested configuration");

    for (const suggestion of run.suggestions) {
      const evidence = suggestion.evidence.length > 0 ? ` — ${suggestion.evidence.join(", ")}` : "";
      lines.push(
        `  ${suggestion.recipe.kind.padEnd(9)} ${suggestion.recipe.id} [${suggestion.pluginId}]${evidence}`,
      );
    }

    lines.push("");
  }

  // Console and stderr output goes there while the TUI is on the screen.
  lines.push(`Diagnostic log: ${diagnosticLogPath()}`);

  return lines.join("\n").trimEnd();
}

/**
Returns true when a report needs setup work.
*/
export function doctorNeedsWork(run: DoctorRun): boolean {
  return (
    run.actions.length > 0 ||
    run.suggestions.length > 0 ||
    run.sections.some((section) => section.findings.some((finding) => finding.status === "fail"))
  );
}

/**
Builds the redacted task delegated to the normal coding agent.
*/
export function buildDoctorAgentPrompt(run: DoctorRun): string {
  const relevantRecipes = run.candidates.map((candidate) => ({
    owner: candidate.pluginId,
    id: candidate.recipe.id,
    kind: candidate.recipe.kind,
    languages: candidate.recipe.languages,
    evidence: candidate.evidence,
    documentation: candidate.recipe.documentation,
  }));
  const actionInstructions = run.actions.flatMap((action) =>
    action.agentInstructions ? [`[${action.pluginId}] ${action.agentInstructions}`] : [],
  );
  return [
    "Finish configuring Pi Agent IDE for this project.",
    "Preserve existing formatter, linter, compiler, and style rules. Do not invent or replace native project settings.",
    "Do not install packages, write credentials, or change source files without the user's normal confirmation.",
    "Pi Agent IDE project configs live in .pi/pi-agent-ide/.",
    "Use only the relevant plugin contributions listed below; each owner remains responsible for its own scope.",
    "",
    formatDoctorReport(run),
    ...(actionInstructions.length > 0 ? ["", "Setup instructions:", ...actionInstructions] : []),
    "",
    "Relevant registered recipes:",
    JSON.stringify(relevantRecipes, null, 2),
    "",
    `Project root: ${run.cwd.includes("://") ? run.cwd : path.resolve(run.cwd)}`,
  ].join("\n");
}
