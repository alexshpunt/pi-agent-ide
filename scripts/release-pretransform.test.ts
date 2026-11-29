import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createBuildJiti, createPretransformTemplate, relocatePretransform } from "#scripts/release-pretransform.ts";

import { identifyPretransformHost, loadWithPretransforms } from "#src/composite/release-pretransform.ts";
const jiti = createBuildJiti();

describe.skipIf(process.platform !== "linux")("release pretransforms", () => {
  it("recognizes the repository's Pi transformer and rejects incompatible options", () => {
    const host = createBuildJiti();
    host.options.fsCache = true;
    expect(identifyPretransformHost(host)).toBe("supported");
    for (const options of [
      { transform: () => ({ code: "" }) },
      { sourceMaps: true },
      { fsCache: false },
      { rebuildFsCache: true },
      { interopDefault: false },
      { jsx: true },
      { transformOptions: {} },
    ]) {
      expect(identifyPretransformHost({ options: { ...host.options, ...options } })).not.toBe("supported");
    }
  });
  it("leaves an incompatible loader untouched and still loads the entry", async () => {
    const transform = () => ({ code: "original" });
    const host = { options: { fsCache: true, interopDefault: true, transform } };
    const result = await loadWithPretransforms(host, "/unused", async () => {
      expect(host.options.transform).toBe(transform);
      expect(host.options.fsCache).toBe(true);
      return 42;
    });
    expect(result).toBe(42);
    expect(host.options.transform).toBe(transform);
  });

  it("restores the host transformer after loading and on failure", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "pretransform-test-"));
    try {
      const source = "export default 1;";
      const template = createPretransformTemplate("entry.js", source);
      writeFileSync(path.join(directory, "pretransforms.json"), JSON.stringify({ "entry.js": template }));
      const host = createBuildJiti();
      host.options.fsCache = true;
      const original = host.options.transform;
      const filename = path.join(directory, "entry.js");
      await expect(loadWithPretransforms(host, directory, async () => {
        expect(host.options.fsCache).toBe(false);
        expect(host.transform({ filename, source, async: true, ts: false })).toBe(
          relocatePretransform(template, source, filename, true),
        );
        const changed = "export default 2;";
        expect(host.transform({ filename, source: changed, async: true, ts: false })).toBe(
          jiti.transform({ filename, source: changed, async: true, ts: false }),
        );
        throw new Error("fixture failure");
      })).rejects.toThrow("fixture failure");
      expect(host.options.transform).toBe(original);
      expect(host.options.fsCache).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves module-relative URL and paths when an installed package moves", () => {
    const source = `export const resource = [import.meta.url, import.meta.filename, import.meta.dirname];`;
    const template = createPretransformTemplate("entry.js", source);
    const filename = "/tmp/install with spaces/dist/entry.js";
    expect(relocatePretransform(template, source, filename, true)).toEqual(
      jiti.transform({ source, filename, async: true, ts: false }),
    );
    expect(relocatePretransform(template, source, filename, false)).toEqual(
      jiti.transform({ source, filename, async: false, ts: false }),
    );
  });

  it("refuses a changed source instead of executing stale compiled code", () => {
    const template = createPretransformTemplate("entry.js", "export default 1;");
    expect(
      relocatePretransform(template, "export default 2;", "/tmp/entry.js", true),
    ).toBeUndefined();
  });
});
