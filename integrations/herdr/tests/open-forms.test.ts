import { describe, expect, it, vi } from "vitest";
import { registerOpenForms } from "#herdr/open-forms.ts";

const form = {
  flowId: "tool:one",
  title: "Choose",
  questions: 2,
  background: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};

function harness(
  terminal: string | undefined = "t1",
  writer = vi.fn(async (_target: string, _value: string) => {}),
) {
  const listeners = new Map<string, (value: unknown) => void>();
  const hooks = new Map<string, () => unknown>();
  const emit = vi.fn((name: string, value: unknown) => listeners.get(name)?.(value));
  const pi = {
    events: {
      on: (name: string, handler: (value: unknown) => void) => listeners.set(name, handler),
      emit,
    },
    on: (name: string, handler: () => unknown) => hooks.set(name, handler),
  };
  registerOpenForms(pi as never, terminal, writer);
  return { emit, hooks, writer };
}

describe("open form label publisher", () => {
  it("requests current state, publishes only metadata and clears on close", async () => {
    const h = harness();
    h.hooks.get("session_start")?.();
    expect(h.emit).toHaveBeenCalledWith("agent:open-forms:request", { version: 1 });
    h.emit("agent:open-forms", { version: 1, forms: [{ ...form, answer: "private" }] });
    h.emit("agent:open-forms", { version: 1, forms: [] });
    await h.hooks.get("session_shutdown")?.();
    expect(h.writer.mock.calls).toEqual([
      ["t1", JSON.stringify({ version: 1, forms: [form] })],
      ["t1", ""],
      ["t1", ""],
    ]);
  });

  it("serializes writes and clears last at shutdown, even after a failure", async () => {
    let release!: () => void;
    const writer = vi.fn(async (_target: string, _value: string) => {
      if (writer.mock.calls.length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        throw new Error("fixture");
      }
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = harness("t1", writer);
      h.emit("agent:open-forms", { version: 1, forms: [form] });
      await vi.waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
      h.emit("agent:open-forms", { version: 1, forms: [{ ...form, title: "Next" }] });
      const shutdown = h.hooks.get("session_shutdown")?.();
      h.emit("agent:open-forms", { version: 1, forms: [form] });
      expect(writer).toHaveBeenCalledTimes(1);
      release();
      await shutdown;
      expect(writer.mock.calls.map((call) => call[1])).toEqual([
        JSON.stringify({ version: 1, forms: [form] }),
        JSON.stringify({ version: 1, forms: [{ ...form, title: "Next" }] }),
        "",
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it("publishes foreground and background forms and limits titles", async () => {
    const h = harness();
    const foreground = {
      ...form,
      flowId: "tool:foreground",
      background: false,
      title: "😀".repeat(130),
    };
    h.emit("agent:open-forms", { version: 1, forms: [foreground, form] });
    await h.hooks.get("session_shutdown")?.();
    expect(JSON.parse(h.writer.mock.calls[0][1])).toEqual({
      version: 1,
      forms: [{ ...foreground, title: "😀".repeat(120) }, form],
    });
  });

  it("ignores malformed and unsupported snapshots", async () => {
    const h = harness();
    h.emit("agent:open-forms", { version: 2, forms: [form] });
    h.emit("agent:open-forms", { version: 1, forms: [{ ...form, questions: [] }] });
    await Promise.resolve();
    expect(h.writer).not.toHaveBeenCalled();
  });

  it("does nothing outside Herdr", () => {
    const h = harness("");
    expect(h.hooks.size).toBe(0);
    h.emit("agent:open-forms", { version: 1, forms: [form] });
    expect(h.writer).not.toHaveBeenCalled();
  });
});
