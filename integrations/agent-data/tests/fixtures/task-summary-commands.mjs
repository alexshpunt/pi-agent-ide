import { writeFile } from "node:fs/promises";

export default function inspectCommands(pi) {
  pi.on("session_start", async (_event, context) => {
    if (process.env.TASK_SUMMARY_COMMANDS_FILE) {
      await writeFile(
        process.env.TASK_SUMMARY_COMMANDS_FILE,
        JSON.stringify({ mode: context.mode, commands: pi.getCommands() }),
      );
    }
  });
}
