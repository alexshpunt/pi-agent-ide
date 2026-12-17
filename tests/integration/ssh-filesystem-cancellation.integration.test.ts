import { expect, test } from "vitest";
import { probeOwnedFilesystemCancellation } from "#integration/support/ssh-filesystem-cancellation-probe.ts";

for (const operation of ["write", "journal"] as const) {
  for (const mode of ["cancel", "deadline"] as const) {
    for (const directFileWorker of operation === "write" ? [false, true] : [false]) {
      const route = directFileWorker ? "direct" : "master";
      test(`filesystem ${operation} ${mode} on the ${route} route reaps its native worker before the owned directory lock is released`, async () => {
        const proof = await probeOwnedFilesystemCancellation(mode, operation, directFileWorker);
        expect(proof).toMatchObject({
          operation,
          mode,
          nativeGoneBeforeTeardown: true,
          siblingAliveBeforeTeardown: true,
          sourcePreserved: true,
          code: mode === "cancel" ? "CANCELLED" : "TIMEOUT",
          effect: operation === "write" ? "unknown" : "not-applied",
        });
        if (operation === "journal") expect(proof.journalGoneBeforeTeardown).toBe(true);
      }, 20000);
    }
  }
}
