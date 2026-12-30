import type { SshTarget } from "agent-ide-axi/backend/ssh";

const REQUIRED_FEATURES = [
  "run_attach",
  "observer_input",
  "loss_notifications",
  "paint_end",
  "resize_notifications",
  "input_notifications",
] as const;

interface MachineListClient {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface HerdrMachineMatch {
  name: string;
  missingFeatures: string[];
}

/** Resolve only unambiguous SSH routes already configured in Herdr. */
export async function resolveHerdrMachine(
  client: MachineListClient,
  target: SshTarget,
): Promise<HerdrMachineMatch | undefined> {
  // Herdr's machine profile does not specify a separate OpenSSH config file.
  if (target.configFile) return undefined;

  const result = await client.call("machine.list", {});
  if (
    !result ||
    typeof result !== "object" ||
    !Array.isArray((result as { machines?: unknown }).machines)
  ) {
    throw new Error("Invalid Herdr machine.list response");
  }
  const machines = (result as { machines: unknown[] }).machines;
  const matches: HerdrMachineMatch[] = [];
  for (const entry of machines) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid Herdr machine.list response");
    const machine = entry as Record<string, unknown>;
    if (
      typeof machine.name !== "string" ||
      !machine.name ||
      typeof machine.target !== "string" ||
      typeof machine.via !== "boolean" ||
      !Array.isArray(machine.features) ||
      !machine.features.every((feature: unknown) => typeof feature === "string")
    ) {
      throw new Error("Invalid Herdr machine.list response");
    }
    if (!machine.via && machine.target === target.host) {
      const features = machine.features;
      matches.push({
        name: machine.name,
        missingFeatures: REQUIRED_FEATURES.filter((feature) => !features.includes(feature)),
      });
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}
