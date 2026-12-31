import { runCodex } from "#src/codex/run-codex.ts";
import { AgentProgram } from "#src/codemode/agent-program.ts";
import { callReporter } from "./call-reporter.ts";
import { chatForAgent } from "./chat-client.ts";
import { describeInProcess } from "./describe-command.ts";

/** Stands in place of the program `codex` and gives its exit code. */
export async function runCodexCommand(args: readonly string[]): Promise<number> {
  const chat = chatForAgent();
  const news = AgentProgram.ofEnvironment() === undefined ? "results" : "messages";
  return runCodex(args, {
    input: process.stdin,
    output: process.stdout,
    describe: () => describeInProcess(news, "codex"),
    async run({ callId, code, maxOutputTokens, callerTools }, signal) {
      const origin = { call: callId };
      const reporter = callReporter(origin);
      try {
        return await chat.run(code, {
          signal,
          origin,
          maxOutputTokens,
          callerTools,
          onCall: reporter && ((state) => reporter.report(state)),
        });
      } finally {
        reporter?.end();
      }
    },
  });
}
