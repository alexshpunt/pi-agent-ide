import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { TerminalSessionSnapshot } from "agent-ide-axi/terminal/types";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { registerBuiltinModules } from "#src/composite/module-registration.ts";
import { guardExtensionApi } from "#src/composite/problem-reports.ts";
import { AgentIdeProcessRegistry, agentIdeProcessRegistry } from "agent-ide-axi/processes/registry";
import {
  AgentIdeProcessesUi,
  renderProcessWidget,
} from "#src/plugins/pi-agent-ide-processes/src/ui.ts";

describe("Agent IDE process registry", () => {
  test("combines active contributions and removes a provider cleanly", () => {
    const registry = new AgentIdeProcessRegistry();
    const listener = vi.fn();
    registry.onDidChange(listener);
    const remove = registry.add({
      id: "terminal",
      list: () => [process("shell:one", "terminal")],
      onDidChange: () => () => undefined,
    });
    registry.add({
      id: "debugger",
      list: () => [process("debug:one", "debugger")],
      onDidChange: () => () => undefined,
    });

    expect(registry.list().map(({ source }) => source)).toEqual(["shell:one", "debug:one"]);
    remove();
    expect(registry.list().map(({ source }) => source)).toEqual(["debug:one"]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  test("changes the active-process display without restarting sessions", () => {
    vi.useFakeTimers();
    try {
      const registry = new AgentIdeProcessRegistry();
      registry.add({
        id: "terminal",
        list: () => [process("shell:one", "terminal")],
        onDidChange: () => () => undefined,
      });
      const ui = new AgentIdeProcessesUi(registry, "detailed", { registerCommand() {} } as never);
      const setWidget = vi.fn();
      const setStatus = vi.fn();
      ui.bind({ hasUI: true, ui: { setWidget, setStatus } } as never);
      expect(vi.getTimerCount()).toBe(1);
      ui.setActivityMode("compact");
      expect(setWidget).toHaveBeenLastCalledWith("agent-ide-processes", undefined);
      expect(setStatus).toHaveBeenLastCalledWith(
        "agent-ide-processes",
        expect.stringContaining("1"),
      );
      expect(vi.getTimerCount()).toBe(0);
      ui.setActivityMode("off");
      expect(setStatus).toHaveBeenLastCalledWith("agent-ide-processes", undefined);
      expect(registry.list()).toHaveLength(1);
      ui.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  test("registers only the namespaced process command", () => {
    const registerCommand = vi.fn();
    const registry = new AgentIdeProcessRegistry();
    const ui = new AgentIdeProcessesUi(registry, "off", { registerCommand } as never);

    expect(registerCommand.mock.calls[0]?.[0]).toBe("agent-ide-processes");
    expect(registerCommand).not.toHaveBeenCalledWith("terminals", expect.anything());
    expect(registerCommand).not.toHaveBeenCalledWith("debuggers", expect.anything());
    ui.dispose();
  });
  test("keeps an open process detail live and stops refreshing after close", async () => {
    vi.useFakeTimers();
    let commandHandler: ((args: string, context: never) => Promise<void>) | undefined;
    let providerListener: () => void = () => undefined;
    let detail = "old output";
    let active = true;
    const requestRender = vi.fn();
    const sendInput = vi.fn();
    let component:
      | {
          render(width: number): string[];
          handleInput?(data: string): void;
        }
      | undefined;
    let closeOverlay: ((value: null) => void) | undefined;
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      list: () => (active ? [{ ...processWithDetail("shell:one", detail), sendInput }] : []),
      onDidChange(listener) {
        providerListener = listener;
        return () => {
          providerListener = () => undefined;
        };
      },
    });
    const ui = new AgentIdeProcessesUi(registry, "off", {
      registerCommand: (_name: string, command: { handler: typeof commandHandler }) => {
        commandHandler = command.handler;
      },
    } as never);
    const overlay = new Promise<null>((resolve) => {
      closeOverlay = resolve;
    });
    const context = {
      mode: "tui",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: vi.fn(),
        setStatus: vi.fn(),
        custom: vi.fn(
          (
            factory: (
              tui: { requestRender(): void },
              currentTheme: ReturnType<typeof theme>,
              keys: undefined,
              done: (value: null) => void,
            ) => NonNullable<typeof component>,
          ) => {
            component = factory({ requestRender }, theme(), undefined, (value: null) =>
              closeOverlay?.(value),
            );
            return overlay;
          },
        ),
      },
    };

    const running = commandHandler?.("", context as never);
    component?.handleInput?.("\r");
    expect(component?.render(80).join("\n")).toContain("old output");
    expect(component?.render(80).join("\n")).toContain("i input");
    component?.handleInput?.("i");
    expect(component?.render(80).join("\n")).toContain("input mode");
    component?.handleInput?.("typed text");
    expect(sendInput).toHaveBeenCalledWith("typed text");
    component?.handleInput?.("\u001b");
    expect(component?.render(80).join("\n")).toContain("i input");
    requestRender.mockClear();

    detail = "new output";
    providerListener();
    expect(requestRender).toHaveBeenCalled();
    expect(component?.render(80).join("\n")).toContain("new output");

    requestRender.mockClear();
    detail = "timer output";
    vi.advanceTimersByTime(1_000);
    expect(requestRender).toHaveBeenCalled();
    expect(component?.render(80).join("\n")).toContain("timer output");
    const framed = component?.render(80) ?? [];
    expect(framed[0]).toContain("Agent IDE Processes");
    expect(
      framed.every((line) => line.startsWith("│") || line.startsWith("╭") || line.startsWith("╰")),
    ).toBe(true);
    expect(
      framed.every((line) => line.endsWith("│") || line.endsWith("╮") || line.endsWith("╯")),
    ).toBe(true);

    active = false;
    providerListener();
    const closedProcess = component?.render(80).join("\n") ?? "";
    expect(closedProcess).not.toContain("timer output");
    component?.handleInput?.("i");
    component?.handleInput?.("ignored after exit");
    expect(sendInput).toHaveBeenCalledTimes(1);
    expect(closedProcess).toContain("esc back");
    closeOverlay?.(null);
    await running;
    requestRender.mockClear();
    providerListener();
    vi.advanceTimersByTime(1_000);
    expect(requestRender).not.toHaveBeenCalled();
    ui.dispose();
    vi.useRealTimers();
  });
  test("closes the overlay on a left press outside it, without stopping anything", async () => {
    let commandHandler: ((args: string, context: never) => Promise<void>) | undefined;
    const stop = vi.fn(async () => undefined);
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      list: () => [{ ...processWithDetail("shell:one", "detail"), stop }],
      onDidChange: () => () => undefined,
    });
    const ui = new AgentIdeProcessesUi(registry, "off", {
      registerCommand: (_name: string, command: { handler: typeof commandHandler }) => {
        commandHandler = command.handler;
      },
    } as never);
    const originalDispatch = vi.fn((event: { x: number }) => ({ hit: event.x >= 10 }));
    const tui: {
      requestRender(): void;
      dispatchMouseToOverlay?: (event: never) => { hit: boolean };
    } = { requestRender() {}, dispatchMouseToOverlay: originalDispatch };
    let focused = true;
    let overlay: Component | undefined;
    const context = {
      mode: "tui",
      hasUI: true,
      ui: {
        notify: vi.fn(),
        setWidget: vi.fn(),
        setStatus: vi.fn(),
        custom: vi.fn(
          (
            factory: (
              tui: unknown,
              theme: unknown,
              keys: unknown,
              done: (v: null) => void,
            ) => Component,
            options: { onHandle?: (handle: { isFocused(): boolean }) => void },
          ) =>
            new Promise<null>((resolve) => {
              overlay = factory(tui, theme(), undefined, resolve);
              options.onHandle?.({ isFocused: () => focused });
            }),
        ),
      },
    };
    const mouse = (type: string, button: string, x: number) => ({ type, button, x }) as never;

    const running = commandHandler?.("", context as never);
    overlay?.handleInput?.("\r");
    overlay?.handleInput?.("d");
    expect(overlay?.render(80).join("\n")).toContain("Stop this process?");
    const dispatch = tui.dispatchMouseToOverlay;

    expect(dispatch?.(mouse("press", "left", 20))).toEqual({ hit: true });
    expect(dispatch?.(mouse("press", "right", 1))).toEqual({ hit: false });
    expect(dispatch?.(mouse("click", "left", 1))).toEqual({ hit: false });
    focused = false;
    expect(dispatch?.(mouse("press", "left", 1))).toEqual({ hit: false });
    focused = true;
    let settled = false;
    void running?.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    expect(dispatch?.(mouse("press", "left", 1))).toEqual({ hit: true });
    await running;
    expect(stop).not.toHaveBeenCalled();
    expect(tui.dispatchMouseToOverlay).toBe(originalDispatch);
    ui.dispose();
  });
  test.each([
    [1, "shell:first"],
    [4, "shell:first"],
    [6, "shell:second"],
    [9, "shell:second"],
  ])("opens the clicked process directly from summary row %i", async (row, source) => {
    let widget: Component | undefined;
    let overlay: Component | undefined;
    let close: (() => void) | undefined;
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      list: () =>
        ["shell:first", "shell:second"].map((id) => processWithDetail(id, `detail ${id}`)),
      onDidChange: () => () => undefined,
    });
    const custom = vi.fn(
      (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => Component) =>
        new Promise<null>((resolve) => {
          close = () => resolve(null);
          overlay = factory({ requestRender() {} }, theme(), undefined, close);
        }),
    );
    const ui = new AgentIdeProcessesUi(registry, "detailed", { registerCommand() {} } as never);
    const click: TuiMouseEvent = {
      type: "click",
      button: "left",
      x: 5,
      y: row,
      screenX: 5,
      screenY: row,
      width: 80,
      height: 11,
      shift: false,
      alt: false,
      ctrl: false,
    };
    try {
      ui.bind({
        mode: "tui",
        hasUI: true,
        ui: {
          setStatus() {},
          notify() {},
          custom,
          setWidget(_key: string, factory?: (tui: unknown, theme: unknown) => Component) {
            widget = factory?.({}, theme());
          },
        },
      } as never);
      widget?.render(80);
      for (const y of [0, 5, 10]) widget?.handleMouse?.({ ...click, y });
      for (const type of ["press", "release", "drag", "wheel"] as const)
        widget?.handleMouse?.({ ...click, type });
      widget?.handleMouse?.({ ...click, button: "right" });
      expect(custom).not.toHaveBeenCalled();
      expect(widget?.handleMouse?.(click)?.handled).toBe(true);
      expect(overlay?.render(80).join("\n")).toContain(`detail ${source}`);
      widget?.handleMouse?.(click);
      expect(custom).toHaveBeenCalledTimes(1);
      overlay?.handleInput?.("\u001b");
      overlay?.handleInput?.("\r");
      expect(overlay?.render(80).join("\n")).toContain(`detail ${source}`);
    } finally {
      close?.();
      await Promise.resolve();
      ui.dispose();
    }
  });
  test("renders different process kinds inside one Agent IDE Processes block", () => {
    const lines = renderProcessWidget(
      [process("shell:one", "terminal"), process("debug:one", "debugger")],
      80,
      theme() as never,
    );
    const text = lines.join("\n");
    expect(text).toContain("Agent IDE Processes");
    expect(text).toContain("2 active");
    expect(text).toContain("terminal · shell:one");
    expect(text).toContain("debugger · debug:one");
  });
});

describe("process list after compaction", () => {
  test("lists active processes of the current Pi session and those without a known owner", () => {
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      compactionGuidance: "terminal-guidance",
      list: () => [
        { ...process("shell:own", "terminal"), sessionId: "current" },
        { ...process("shell:other", "terminal"), sessionId: "previous" },
      ],
      onDidChange: () => () => undefined,
    });
    registry.add({
      id: "debugger",
      list: () => [process("debug:one", "debugger")],
      onDidChange: () => () => undefined,
    });

    const notice = registry.compactionNotice("current") ?? "";
    expect(notice).toContain("shell:own");
    expect(notice).toContain("debug:one");
    expect(notice).toContain("terminal-guidance");
    expect(notice).not.toContain("shell:other");
  });

  test("stays silent when the current Pi session has no active process", () => {
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      compactionGuidance: "terminal-guidance",
      list: () => [{ ...process("shell:other", "terminal"), sessionId: "previous" }],
      onDidChange: () => () => undefined,
    });

    expect(registry.compactionNotice("current")).toBeUndefined();
  });
});

describe("recovery notice", () => {
  test("includes a process's current recovery detail and contributions from other providers", () => {
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      list: () => [
        {
          ...process("shell:watch", "terminal"),
          recoveryDetail: "elapsed 123s\nlatest-output-427",
        },
      ],
      onDidChange: () => () => undefined,
    });
    const notice = registry.compactionNotice("current", [
      "circus agent host/t123 · researcher · working",
    ]);
    expect(notice).toContain("shell:watch");
    expect(notice).toContain("elapsed 123s");
    expect(notice).toContain("latest-output-427");
    expect(notice).toContain("circus agent host/t123");
  });

  test("retains both the end of a long output and an owned agent when processes are numerous", () => {
    const registry = new AgentIdeProcessRegistry();
    registry.add({
      id: "terminal",
      list: () =>
        Array.from({ length: 20 }, (_, i) => ({
          ...process(`shell:watch${i}`, "terminal"),
          recoveryDetail: `${"x".repeat(2000)}output-tail-843`,
        })),
      onDidChange: () => () => undefined,
    });
    const notice = registry.compactionNotice("current", ["circus agent host/t123"]);
    expect(notice).toContain("output-tail-843");
    expect(notice).toContain("circus agent host/t123");
    expect(notice?.length).toBeLessThanOrEqual(6000);
  });

  test("bounds the whole notice even when providers contribute many long entries", () => {
    const registry = new AgentIdeProcessRegistry();
    const notice = registry.compactionNotice(
      "current",
      Array.from({ length: 200 }, (_, i) => `circus agent host/t${i} ${"x".repeat(2000)}`),
    );
    expect(notice).toBeDefined();
    expect(notice?.length).toBeLessThanOrEqual(6000);
    expect(notice).toContain("circus agent host/t0");
    expect(notice).toContain("circus ls");
  });
});

describe("recovery lifecycle", () => {
  test("reports an unavailable external snapshot instead of silently dropping it", async () => {
    vi.useFakeTimers();
    try {
      const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
      const sent = vi.fn();
      const pi = {
        on(name: string, handler: (event: unknown, context: unknown) => unknown) {
          hooks.set(name, handler);
        },
        events: {
          on: () => () => undefined,
          emit(name: string, request: { provide(provider: unknown): void }) {
            if (name !== "agent-ide:recovery-providers") return;
            request.provide({ id: "circus", list: () => new Promise(() => {}) });
          },
        },
        sendMessage: sent,
      };
      agentIdeProcessRegistry(pi as never);
      const pending = hooks.get("session_compact")?.(
        {},
        { sessionManager: { getSessionId: () => "current" } },
      );
      await vi.advanceTimersByTimeAsync(12000);
      await pending;
      expect(sent).toHaveBeenCalledTimes(1);
      const message = sent.mock.calls[0]?.[0] as { content: string } | undefined;
      expect(message?.content).toContain("circus ls");
    } finally {
      vi.useRealTimers();
    }
  });
  test("combines live process and external snapshots after compact and reload", async () => {
    const hooks = new Map<string, (event: unknown, context: unknown) => unknown>();
    const sent = vi.fn();
    const pi = {
      on(name: string, handler: (event: unknown, context: unknown) => unknown) {
        hooks.set(name, handler);
      },
      events: {
        on: () => () => undefined,
        emit(name: string, request: { provide(provider: unknown): void }) {
          if (name !== "agent-ide:recovery-providers") return;
          request.provide({ id: "fixture", list: async () => ["circus agent host/t987"] });
        },
      },
      sendMessage: sent,
    };
    const registry = agentIdeProcessRegistry(pi as never);
    registry.add({
      id: "terminal",
      list: () => [process("shell:live-fixture", "terminal")],
      onDidChange: () => () => {},
    });
    const context = { sessionManager: { getSessionId: () => "current" } };
    await hooks.get("session_compact")?.({}, context);
    expect(sent).toHaveBeenCalledTimes(1);
    const compact = sent.mock.calls[0]?.[0] as { content: string };
    expect(compact.content).toContain("shell:live-fixture");
    expect(compact.content).toContain("circus agent host/t987");
    hooks.get("session_start")?.({ reason: "reload" }, context);
    const result = (await hooks.get("before_agent_start")?.({}, context)) as {
      message: { content: string };
    };
    expect(result.message.content).toContain("shell:live-fixture");
    expect(result.message.content).toContain("circus agent host/t987");
    expect(await hooks.get("before_agent_start")?.({}, context)).toBeUndefined();
  });
});

describe("agent-ide:processes event", () => {
  function host() {
    const published: unknown[] = [];
    const listeners = new Map<string, ((payload: unknown) => void)[]>();
    const pi = {
      on: () => undefined,
      events: {
        on: (name: string, listener: (payload: unknown) => void) => {
          listeners.set(name, [...(listeners.get(name) ?? []), listener]);
          return () => undefined;
        },
        emit: (name: string, payload: unknown) => {
          if (name === "agent-ide:processes") published.push(payload);
          for (const listener of listeners.get(name) ?? []) listener(payload);
        },
      },
    };
    return { pi, published };
  }
  type Item = Omit<ReturnType<typeof process>, "status"> & {
    cwd?: string;
    startedAt?: number;
    status: "running" | "stopping";
  };
  function changing(initial: Item[]) {
    let items = initial;
    const listeners = new Set<() => void>();
    return {
      provider: {
        id: "terminal",
        list: () => items,
        onDidChange: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      set(next: Item[]) {
        items = next;
        for (const listener of listeners) listener();
      },
    };
  }

  test("publishes the list when a session starts, changes and ends, with no UI loaded", () => {
    const { pi, published } = host();
    const source = changing([]);
    agentIdeProcessRegistry(pi as never).add(source.provider);
    published.length = 0;

    source.set([
      {
        ...process("shell:watch", "terminal"),
        cwd: "/work",
        startedAt: 1700000000000,
        description: "make watch",
      },
    ]);
    source.set([
      { ...process("shell:watch", "terminal"), description: "make watch", status: "stopping" },
    ]);
    source.set([]);

    expect(published).toEqual([
      {
        version: 1,
        processes: [
          {
            address: "shell:watch",
            kind: "terminal",
            title: "terminal",
            description: "make watch",
            status: "running",
            cwd: "/work",
            startedAt: 1700000000000,
          },
        ],
      },
      {
        version: 1,
        processes: [
          {
            address: "shell:watch",
            kind: "terminal",
            title: "terminal",
            description: "make watch",
            status: "stopping",
          },
        ],
      },
      { version: 1, processes: [] },
    ]);
  });

  test("skips changes that leave the published data the same", () => {
    const { pi, published } = host();
    const source = changing([process("shell:one", "terminal")]);
    agentIdeProcessRegistry(pi as never).add(source.provider);
    published.length = 0;

    source.set([process("shell:one", "terminal")]);

    expect(published).toEqual([]);
  });

  test("replays current snapshots on valid requests without disturbing change deduplication", () => {
    const { pi, published } = host();
    const registry = agentIdeProcessRegistry(pi as never);
    pi.events.emit("agent-ide:processes:request", { version: 1 });
    expect(published).toEqual([{ version: 1, processes: [] }]);

    const source = changing([process("shell:one", "terminal")]);
    registry.add(source.provider);
    const snapshot = published.at(-1);
    published.length = 0;
    pi.events.emit("agent-ide:processes:request", { version: 1 });
    pi.events.emit("agent-ide:processes:request", { version: 1 });
    source.set([process("shell:one", "terminal")]);
    for (const invalid of [null, {}, { version: 2 }, "request"]) {
      pi.events.emit("agent-ide:processes:request", invalid);
    }
    expect(published).toEqual([snapshot, snapshot]);
    source.set([]);
    expect(published.at(-1)).toEqual({ version: 1, processes: [] });
  });

  test("keeps the payload bounded", () => {
    const { pi, published } = host();
    const source = changing([]);
    agentIdeProcessRegistry(pi as never).add(source.provider);
    published.length = 0;

    source.set(
      Array.from({ length: 80 }, (_, index) => ({
        ...process(`shell:p${index}`, "terminal"),
        description: "x".repeat(5000),
      })),
    );

    const payload = published[0] as { processes: { address: string; description: string }[] };
    expect(payload.processes).toHaveLength(50);
    expect(payload.processes[0]?.address).toBe("shell:p0");
    expect(payload.processes[0]?.description.length).toBeLessThanOrEqual(300);
  });
});

describe("agent-ide:kill event", () => {
  function bus() {
    const listeners = new Map<string, ((payload: unknown) => void)[]>();
    const results: unknown[] = [];
    const events = {
      on: (name: string, listener: (payload: unknown) => void) => {
        listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        return () => undefined;
      },
      emit: (name: string, payload: unknown) => {
        if (name === "agent-ide:kill-result") results.push(payload);
        for (const listener of listeners.get(name) ?? []) listener(payload);
      },
    };
    const pi = { on: () => undefined, events };
    return { pi, events, results };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("ends the named process and answers with a result", async () => {
    const { pi, events, results } = bus();
    const stop = vi.fn(async () => undefined);
    agentIdeProcessRegistry(pi as never).add({
      id: "terminal",
      list: () => [{ ...process("shell:watch", "terminal"), stop }],
      onDidChange: () => () => undefined,
    });

    events.emit("agent-ide:kill", { version: 1, address: "shell:watch" });
    await settled();

    expect(stop).toHaveBeenCalledOnce();
    expect(results).toEqual([{ version: 1, address: "shell:watch", outcome: "stopped" }]);
  });

  test("answers an unknown or already ended address without throwing", async () => {
    const { pi, events, results } = bus();
    agentIdeProcessRegistry(pi as never).add({
      id: "terminal",
      list: () => [],
      onDidChange: () => () => undefined,
    });

    expect(() =>
      events.emit("agent-ide:kill", { version: 1, address: "shell:gone" }),
    ).not.toThrow();
    await settled();

    expect(results).toEqual([{ version: 1, address: "shell:gone", outcome: "unknown" }]);
  });

  test("answers a failing stop with the failure, and ignores a malformed request", async () => {
    const { pi, events, results } = bus();
    agentIdeProcessRegistry(pi as never).add({
      id: "debugger",
      list: () => [
        {
          ...process("debug:one", "debugger"),
          stop: async () => {
            throw new Error("adapter refused");
          },
        },
      ],
      onDidChange: () => () => undefined,
    });

    events.emit("agent-ide:kill", { version: 1, address: "debug:one" });
    events.emit("agent-ide:kill", { version: 2, address: "debug:one" });
    events.emit("agent-ide:kill", { address: 7 });
    events.emit("agent-ide:kill", null);
    await settled();

    expect(results).toEqual([
      { version: 1, address: "debug:one", outcome: "failed", message: "adapter refused" },
    ]);
  });
});

describe("Agent IDE process registry across built-in modules", () => {
  test("a process added by one module reaches the display of another", async () => {
    const host: Pick<ExtensionAPI, "on" | "events"> = {
      on: () => () => undefined,
      events: createEventBus(),
    };
    let shown: AgentIdeProcessRegistry | undefined;
    const failed = await registerBuiltinModules(
      [
        {
          id: "ide.processes",
          dependencies: [],
          register: (api) => {
            shown = agentIdeProcessRegistry(api);
          },
        },
        {
          id: "ide.terminal",
          dependencies: ["ide.processes"],
          register: (api) => {
            agentIdeProcessRegistry(api).add({
              id: "terminal",
              list: () => [process("shell:watch", "terminal")],
              onDidChange: () => () => undefined,
            });
          },
        },
      ],
      host as ExtensionAPI,
      { preferences: {} },
      {
        guard: (api, owner) => guardExtensionApi(api, owner, () => undefined),
        report: () => undefined,
      },
    );

    expect([...failed]).toEqual([]);
    expect(shown?.list().map(({ source }) => source)).toEqual(["shell:watch"]);
  });
});

function process(source: string, kind: string) {
  return {
    source,
    kind,
    title: kind,
    description: source,
    status: "running" as const,
    stop: async () => undefined,
  };
}
function processWithDetail(source: string, detail: string) {
  return {
    ...process(source, "terminal"),
    terminal: {
      id: source,
      source,
      command: "watch",
      cwd: "/workspace",
      shell: "Bash",
      shellFamily: "posix",
      background: true,
      status: "running",
      startedAt: 0,
      elapsedMs: 0,
      output: detail,
    } as TerminalSessionSnapshot,
  };
}
function theme() {
  return { fg: (_color: string, text: string) => text };
}
