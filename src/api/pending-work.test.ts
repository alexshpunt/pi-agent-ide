import { createEventBus } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { publishPendingWork, type PendingWork } from "#src/api/pending-work.ts";

it("publishes a fresh snapshot and stops contributing after disposal", () => {
  const events = createEventBus();
  const item = {
    kind: "shell",
    summary: "fixture-build",
    state: "running",
    wakes: true,
    startedAt: 42,
  };
  let current: PendingWork[] = [item];
  const stop = publishPendingWork({ events } as never, () => current);
  const read = () => {
    const items: PendingWork[] = [];
    events.emit("agent:pending-work", {
      version: 1,
      add: (value: PendingWork) => items.push(value),
    });
    return items;
  };
  expect(read()).toEqual([item]);
  current = [];
  expect(read()).toEqual([]);
  current = [item];
  stop();
  expect(read()).toEqual([]);
});
