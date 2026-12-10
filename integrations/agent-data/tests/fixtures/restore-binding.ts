import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Resume a persisted session through Pi's normal session-switch path. */
export default function restoreBinding(pi: ExtensionAPI): void {
  pi.registerCommand("restore-binding", {
    description: "Restore the test session",
    async handler(_args, ctx) {
      const session = process.env.TEST_BINDING_SESSION;
      if (!session) throw new Error("Missing test session path");
      await ctx.switchSession(session, {
        async withSession(current) {
          await current.sendUserMessage("Inspect the restored binding.");
        },
      });
    },
  });
}
