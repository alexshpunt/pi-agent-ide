import { AgentDataError, type AgentDataEffect } from "#agent-data/errors.ts";
import type { LinearOperations, LinearReceipt } from "./provider.ts";

/** The part of pi-agent-linear's operation backend this integration calls. */
interface LinearBackend {
  invoke(
    workspace: string,
    operation: string,
    input: Readonly<Record<string, unknown>>,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ effect: AgentDataEffect; data?: unknown; error?: string }>;
}

// Named by a variable so that a checkout without the dependency link still loads this integration:
// the module is imported only when a project's config chooses the Linear provider, and its types
// stay out of this package's typecheck.
const BACKEND_MODULE = "pi-agent-linear/src/operation-backend.ts";

async function loadBackend(): Promise<LinearBackend> {
  try {
    const module = (await import(BACKEND_MODULE)) as {
      createLinearOperationBackend: (run: undefined, source: "task") => LinearBackend;
    };
    return module.createLinearOperationBackend(undefined, "task");
  } catch (cause) {
    throw new AgentDataError(
      "AGENT_DATA_NOT_CONFIGURED",
      `pi-agent-linear cannot be loaded: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

function failure(error: unknown): LinearReceipt | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { code, effect } = error as { code?: unknown; effect?: unknown };
  if (typeof code !== "string" || !/^LINEAR_[A-Z_]+$/u.test(code)) return undefined;
  return {
    effect: effect === "applied" || effect === "unknown" ? effect : "not-applied",
    error: code,
  };
}

/**
 * Run Linear operations through pi-agent-linear's backend, which owns the connection, the
 * credentials and the transport. The caller's working directory selects the project-level
 * settings of that backend.
 */
export function createLinearOperations(options: {
  readonly workspace: string;
  readonly cwd: string;
}): LinearOperations {
  let backend: Promise<LinearBackend> | undefined;
  return {
    async invoke(operation, input, signal) {
      backend ??= loadBackend();
      const loaded = await backend.catch((error: unknown) => {
        backend = undefined;
        throw error;
      });
      try {
        const receipt = await loaded.invoke(
          options.workspace,
          operation,
          input,
          options.cwd,
          signal,
        );
        return {
          effect: receipt.effect,
          ...(receipt.data === undefined ? {} : { data: receipt.data }),
          ...(receipt.error === undefined ? {} : { error: receipt.error }),
        };
      } catch (error) {
        const failed = failure(error);
        if (failed) return failed;
        throw error;
      }
    },
  };
}
