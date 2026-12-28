import { expect, test } from "vitest";
import { withProviderReason } from "./provider-reason.ts";
import { ResourceError } from "./resource-error.ts";

const failure = (metadata: { providerReason?: string }, effect: "not-applied" | "unknown") =>
  new ResourceError("REJECTED", "fixture://a", effect, { metadata });

test("the sentence of the provider follows the reason, or stands alone when it names the address", () => {
  const sentence = failure({ providerReason: "The title is empty" }, "not-applied");
  expect(withProviderReason("REJECTED: fixture://a", sentence)).toBe(
    "REJECTED: fixture://a. The title is empty.",
  );
  const complete = { providerReason: "fixture://a has no title." };
  expect(withProviderReason("Failed", failure(complete, "not-applied"))).toBe(
    "fixture://a has no title.",
  );
  expect(withProviderReason("Unknown", failure(complete, "unknown"))).toBe(
    "Unknown. fixture://a has no title.",
  );
});

test("nothing but an own, short sentence of the provider becomes public", () => {
  let accesses = 0;
  const getter = Object.defineProperty({}, "providerReason", {
    get() {
      accesses++;
      return "private";
    },
  });
  for (const metadata of [
    getter,
    Object.create({ providerReason: "private" }) as object,
    { providerReason: "x".repeat(501) },
    { headers: "private" },
  ]) {
    const error = failure(metadata, "not-applied");
    expect(error.metadata).toBeUndefined();
    expect(withProviderReason("Failed", Object.assign(new Error("Failed"), { metadata }))).toBe(
      "Failed",
    );
  }
  expect(accesses).toBe(0);
});
