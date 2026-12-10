import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Resume a persisted session through Pi's normal session-switch path. */
export default function restoreBinding(pi: ExtensionAPI): void {
  pi.on("resources_discover", (event) => {
    if (event.reason === "reload" && process.env.TEST_BINDING_RELOAD === "1") {
      pi.sendUserMessage("Inspect the restored binding after reload.", { deliverAs: "followUp" });
    }
  });
  pi.registerCommand("restore-binding", {
    description: "Restore the test session",
    async handler(_args, ctx) {
      const session = process.env.TEST_BINDING_SESSION;
      if (!session) throw new Error("Missing test session path");
      await ctx.switchSession(session, {
        async withSession(current) {
          if (process.env.TEST_BINDING_RELOAD === "1") {
            await current.reload();
          } else {
            await current.sendUserMessage("Inspect the restored binding.");
          }
        },
      });
    },
  });
}
