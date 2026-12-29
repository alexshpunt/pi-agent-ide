import { afterEach, expect, test } from "vitest";

import { displayTail } from "#src/plugins/pi-agent-ide-terminal/src/bridge/display-tail.ts";
import {
  takeBridgeEndpoint,
  type BridgeEndpoint,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/terminal-bridge.ts";
import {
  BRIDGE_SOCKET_ENV,
  BRIDGE_TOKEN_ENV,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";

const endpointKey = Symbol.for("pi-agent-ide.terminal-bridge.endpoint");
type Cache = { [endpointKey]?: BridgeEndpoint | null };

afterEach(() => {
  delete (globalThis as Cache)[endpointKey];
});

test("the tail keeps the two latest non-empty lines", () => {
  expect(displayTail("one\ntwo\n\nthree\n\n", 2, 100)).toEqual(["two", "three"]);
});

test("a carriage return overwrites the line, as a progress bar does", () => {
  expect(displayTail("start\nprogress 10%\rprogress 55%\rprogress 100%", 2, 100)).toEqual([
    "start",
    "progress 100%",
  ]);
});

test("backspace and tab are applied and other controls dropped", () => {
  expect(displayTail("ab\bc\tx\u0001y", 1, 100)).toEqual(["ac  xy"]);
});

test.each([8, 9, 10])("a long line is cut at a code point boundary (emoji after %i)", (length) => {
  const line = displayTail(`${"a".repeat(length)}😀 and more text`, 1, 10)[0] ?? "";
  expect(line).toMatch(/^a+…$/u);
  expect(line.length).toBeLessThanOrEqual(10);
});

test("the endpoint is read once and removed from the environment", () => {
  const environment: NodeJS.ProcessEnv = {
    [BRIDGE_SOCKET_ENV]: "/tmp/example/t",
    [BRIDGE_TOKEN_ENV]: "secret-token",
  };
  const endpoint = takeBridgeEndpoint(environment);
  expect(endpoint).toMatchObject({ socketPath: "/tmp/example/t", token: "secret-token" });
  expect(environment[BRIDGE_SOCKET_ENV]).toBeUndefined();
  expect(environment[BRIDGE_TOKEN_ENV]).toBeUndefined();
  // A reloaded extension no longer sees the variables and reuses the first read.
  expect(takeBridgeEndpoint({})).toBe(endpoint);
});

test("without an endpoint the bridge stays off", () => {
  expect(takeBridgeEndpoint({})).toBeUndefined();
  expect(takeBridgeEndpoint({ [BRIDGE_SOCKET_ENV]: "/tmp/x/t" })).toBeUndefined();
});
