import { expect, test } from "vitest";
import { ResourceError } from "./resource-error.ts";

const rateLimit = {
  retryAfterMs: 37000,
  resetAt: 1900000037000,
  requestsLimit: 2500,
  requestsRemaining: 0,
  complexityLimit: 3000000,
  complexityRemaining: 23,
  endpointLimit: 100,
  endpointRemaining: 0,
  endpoint: "fixture_read",
};

test("metadata accessors and inherited private fields are not evaluated or copied", () => {
  let accesses = 0;
  const value = { requestsRemaining: 0 };
  Object.defineProperty(value, "retryAfterMs", {
    get() {
      accesses++;
      throw Error("private");
    },
  });
  const error = new ResourceError("RATE_LIMITED", "fixture://resource", "unknown", {
    metadata: { rateLimit: value },
  });
  expect(error.metadata).toEqual({ rateLimit: { requestsRemaining: 0 } });
  expect(accesses).toBe(0);
  const inheritedMetadata = {};
  Object.setPrototypeOf(inheritedMetadata, { rateLimit });
  const inherited = new ResourceError("RATE_LIMITED", "fixture://resource", "unknown", {
    metadata: inheritedMetadata,
  });
  expect(inherited.metadata).toBeUndefined();
});
