import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { createPretransformTemplate, relocatePretransform } from "#scripts/release-pretransform.ts";

import { identifyPretransformHost } from "#src/composite/release-pretransform.ts";
const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const jiti = require("jiti").createJiti(import.meta.url, { fsCache: false });

describe("release pretransforms", () => {
  it("recognizes the repository's Pi transformer and rejects incompatible options", () => {
    const host = require("jiti").createJiti(import.meta.url, { fsCache: false });
    host.options.fsCache = true;
    expect(identifyPretransformHost(host)).toBe("supported");
    const changed = { options: { ...host.options, transform: () => ({ code: "" }) } };
    expect(identifyPretransformHost(changed)).not.toBe("supported");
    expect(identifyPretransformHost({ options: { ...host.options, sourceMaps: true } })).not.toBe(
      "supported",
    );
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
