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

it("only forwards the known handoff purpose and otherwise publishes the normal snapshot", () => {
  const events = createEventBus();
  const ordinary = {
    kind: "shell",
    summary: "fixture",
    state: "completed",
    wakes: false,
    startedAt: 1,
    endedAt: 2,
  };
  const handoff = {
    kind: "shell",
    summary: "fixture",
    state: "delivering",
    wakes: true,
    startedAt: 1,
  };
  const stop = publishPendingWork({ events } as never, (purpose) =>
    purpose === "pane-handoff" ? [handoff] : [ordinary],
  );
  const read = (purpose?: string) => {
    const items: PendingWork[] = [];
    events.emit("agent:pending-work", {
      version: 1,
      add: (value: PendingWork) => items.push(value),
      ...(purpose === undefined ? {} : { purpose }),
    });
    return items;
  };
  expect(read("pane-handoff")).toEqual([handoff]);
  expect(read()).toEqual([ordinary]);
  expect(read("unknown-purpose")).toEqual([ordinary]);
  stop();
});
