import { runOwnedSshCommand } from "./owned-command.ts";
import { packagedSource } from "./packaged-source.ts";
import { remotePython } from "./ssh-transport.ts";
import type { SshTarget } from "./ssh.ts";

const worker = packagedSource(new URL("./ssh-temp-files-worker.py", import.meta.url));

/** Write texts to a new private directory of the target and return its native path. */
export async function writeSshTempFiles(
  target: SshTarget,
  files: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<string> {
  const { stdout, stderr, exitCode } = await runOwnedSshCommand(
    target,
    remotePython(await worker),
    [],
    target.workspace,
    {
      ...(signal === undefined ? {} : { signal }),
      effect: "not-applied",
      input: Buffer.from(JSON.stringify(files)),
      timeoutMs: 120_000,
      maxBytes: 64 * 1024,
    },
  );
  if (exitCode !== 0)
    throw new Error(
      `Cannot write a temporary file on ${target.id}: ${stderr.toString("utf8").trim()}`,
    );
  return stdout.toString("utf8");
}
