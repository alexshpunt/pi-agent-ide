import { expect, test } from "vitest";

import { probeOwnedFilesystemCancellation } from "#integration/support/ssh-filesystem-cancellation-probe.ts";

for (const mode of ["cancel", "deadline"] as const)
  for (const directFileWorker of [false, true])
    test(`a write that ends by ${mode} on the ${directFileWorker ? "direct" : "master"} route reaps its native worker before the directory lock is released`, async () => {
      expect(await probeOwnedFilesystemCancellation(mode, directFileWorker)).toMatchObject({
        mode,
        nativeGoneBeforeTeardown: true,
        siblingAliveBeforeTeardown: true,
        sourcePreserved: true,
      });
    }, 60_000);
