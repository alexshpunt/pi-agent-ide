import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface SupabaseConfig {
  readonly supabaseUrl: string;
  readonly secretKey: string;
}

/** `${PI_CODING_AGENT_DIR:-~/.pi/agent}/config/pi-agent-state.json` */
export function supabaseConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const agentDir = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "config", "pi-agent-state.json");
}

/**
 * Read the connection settings on every call, so a fixed file applies without a reload.
 * Environment variables override the file. Returns undefined when either value is missing.
 */
export async function loadSupabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SupabaseConfig | undefined> {
  let file: Partial<SupabaseConfig> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(supabaseConfigPath(env), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) file = parsed;
  } catch {
    // A missing or malformed file leaves only the environment.
  }
  const supabaseUrl = env.PI_AGENT_STATE_SUPABASE_URL || file.supabaseUrl;
  const secretKey = env.PI_AGENT_STATE_SUPABASE_SECRET_KEY || file.secretKey;
  if (
    typeof supabaseUrl !== "string" ||
    !supabaseUrl ||
    typeof secretKey !== "string" ||
    !secretKey
  )
    return undefined;
  return { supabaseUrl: supabaseUrl.replace(/\/+$/u, ""), secretKey };
}
