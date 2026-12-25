import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Test extension: when the first run settles, compacts the session with a fixed summary (so no
 * model is asked) and then sends a user message to start the next turn.
 */
export default function compactOnce(pi: ExtensionAPI): void {
  let done = false;
  pi.on("session_before_compact", (event) => ({
    compaction: {
      summary: "Summary of the earlier work.",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
    },
  }));
  pi.on("agent_settled", (_event, context) => {
    if (done) return;
    done = true;
    context.compact({
      onComplete: () => pi.sendUserMessage("Continue after the compaction."),
      // A failed compaction becomes visible in the next request instead of a hung run.
      onError: (error) => pi.sendUserMessage(`Compaction failed: ${error.message}`),
    });
  });
}
