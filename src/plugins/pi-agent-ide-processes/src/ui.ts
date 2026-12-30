import {
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Key,
  matchesKey,
  MouseRegion,
  SelectList,
  Text,
  truncateToWidth,
  visibleWidth,
  type OverlayHandle,
  type SelectItem,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import type { AgentIdeProcess, AgentIdeProcessRegistry } from "agent-ide-axi/processes/registry";
import {
  renderActiveTerminal,
  renderTerminalResult,
} from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";

export type ProcessActivityMode = "detailed" | "compact" | "off";

/** Owns the unified active-process widget and `/agent-ide-processes` overlay. */
export class AgentIdeProcessesUi {
  #context: ExtensionContext | undefined;
  #closed = false;
  #overlay: Promise<void> | undefined;
  #elapsedTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly registry: AgentIdeProcessRegistry,
    private activityMode: ProcessActivityMode,
    pi: ExtensionAPI,
  ) {
    registry.onDidChange(() => this.#render());
    pi.registerCommand("agent-ide-processes", {
      description: "Show active terminal processes created by Agent IDE",
      handler: async (_args, context) => {
        this.bind(context);
        if (context.mode !== "tui") {
          context.ui.notify("The Agent IDE process overlay requires the TUI.", "info");
          return;
        }
        await this.#openOverlay(context);
      },
    });
  }

  setActivityMode(mode: ProcessActivityMode): void {
    if (mode === this.activityMode) return;
    this.activityMode = mode;
    this.#render();
  }

  bind(context: ExtensionContext): void {
    if (this.#closed) return;
    this.#context = context;
    this.#render();
  }

  dispose(): void {
    this.#closed = true;
    if (this.#elapsedTimer !== undefined) clearInterval(this.#elapsedTimer);
    this.#elapsedTimer = undefined;
    this.#context?.ui.setWidget("agent-ide-processes", undefined);
    this.#context?.ui.setStatus("agent-ide-processes", undefined);
    this.#context = undefined;
  }

  #active(): readonly AgentIdeProcess[] {
    return this.registry.list();
  }

  #render(): void {
    const context = this.#context;
    if (this.#closed || context === undefined || !context.hasUI) return;
    const active = this.#active();
    if (this.activityMode === "off" || active.length === 0) {
      context.ui.setWidget("agent-ide-processes", undefined);
      context.ui.setStatus("agent-ide-processes", undefined);
      if (this.#elapsedTimer !== undefined) clearInterval(this.#elapsedTimer);
      this.#elapsedTimer = undefined;
      return;
    }
    if (this.activityMode === "compact") {
      if (this.#elapsedTimer !== undefined) clearInterval(this.#elapsedTimer);
      this.#elapsedTimer = undefined;
      context.ui.setWidget("agent-ide-processes", undefined);
      context.ui.setStatus("agent-ide-processes", `Agent IDE processes: ${active.length}`);
      return;
    }
    context.ui.setStatus("agent-ide-processes", undefined);
    context.ui.setWidget(
      "agent-ide-processes",
      (_tui, theme) =>
        createProcessWidget(active, theme, (source) => {
          void this.#openOverlay(context, source).catch((error: unknown) => {
            context.ui.notify(`Could not open process details: ${String(error)}`, "error");
          });
        }),
      { placement: "belowEditor" },
    );
    this.#elapsedTimer ??= setInterval(() => this.#render(), 1_000);
  }

  #openOverlay(context: ExtensionContext, source?: string): Promise<void> {
    this.#overlay ??= this.#showOverlay(context, source).finally(() => {
      this.#overlay = undefined;
    });
    return this.#overlay;
  }

  async #showOverlay(context: ExtensionContext, initialSource?: string): Promise<void> {
    for (;;) {
      if (this.#active().length === 0) {
        context.ui.notify("No active Agent IDE processes.", "info");
        return;
      }

      let disposeRefresh: () => void = () => undefined;
      let stopDismissOnOutsidePress: () => void = () => undefined;
      let overlayHandle: OverlayHandle | undefined;
      let refreshTimer: ReturnType<typeof setInterval> | undefined;
      let action: { readonly source: string } | null;
      try {
        action = await context.ui.custom<{ readonly source: string } | null>(
          (tui, theme, _keys, done) => {
            let active = this.#active();
            let selected = active.find((process) => process.source === initialSource);
            let page: "list" | "detail" | "input" | "confirm" = selected ? "detail" : "list";
            initialSource = undefined;
            const createList = (selectedSource?: string): SelectList => {
              const items: SelectItem[] = active.map((process) => ({
                value: process.source,
                label: `${process.status}  ${process.kind}  ${process.title}`,
                description: process.description,
              }));
              const next = new SelectList(items, Math.min(items.length, 12), {
                selectedPrefix: (text) => theme.fg("accent", text),
                selectedText: (text) => theme.fg("accent", text),
                description: (text) => theme.fg("muted", text),
                scrollInfo: (text) => theme.fg("dim", text),
                noMatch: (text) => theme.fg("warning", text),
              });
              const selectedIndex = items.findIndex((item) => item.value === selectedSource);
              if (selectedIndex >= 0) next.setSelectedIndex(selectedIndex);
              next.onSelect = (item) => {
                selected = active.find((process) => process.source === item.value);
                page = "detail";
                tui.requestRender();
              };
              next.onCancel = () => done(null);
              return next;
            };
            let list = createList(selected?.source);
            const refresh = (): void => {
              const selectedSource = selected?.source ?? list.getSelectedItem()?.value;
              active = this.#active();
              selected =
                page === "list"
                  ? undefined
                  : active.find((process) => process.source === selectedSource);
              list = createList(selectedSource);
              tui.requestRender();
            };
            disposeRefresh = this.registry.onDidChange(refresh);
            stopDismissOnOutsidePress = dismissOnOutsidePress(
              tui,
              () => overlayHandle?.isFocused() === true,
              () => done(null),
            );
            refreshTimer = setInterval(refresh, 1_000);

            return {
              invalidate: () => list.invalidate(),
              render(width: number) {
                const container = new Container();

                if (page === "list") {
                  container.addChild(list);
                  container.addChild(
                    new Text(
                      theme.fg(
                        "dim",
                        active.length === 0 ? "esc close" : "enter view · d stop · esc close",
                      ),
                      1,
                      0,
                    ),
                  );
                } else if (selected === undefined) {
                  container.addChild(
                    new Text(theme.fg("warning", "Process is no longer active."), 1, 0),
                  );
                  container.addChild(new Text(theme.fg("dim", "esc back"), 1, 0));
                } else {
                  container.addChild(processDetail(selected, theme));
                  container.addChild(
                    new Text(
                      theme.fg(
                        page === "confirm" ? "warning" : "dim",
                        page === "confirm"
                          ? "Stop this process? y confirm · n/esc cancel"
                          : page === "input"
                            ? "input mode · type to send · esc stop input"
                            : selected.sendInput === undefined
                              ? "esc back · d stop"
                              : "i input · esc back · d stop",
                      ),
                      1,
                      0,
                    ),
                  );
                }
                const accent = (text: string): string => theme.fg("accent", text);
                const innerWidth = Math.max(1, width - 2);
                return [
                  borderTop("Agent IDE Processes", `${active.length} active`, width, accent),
                  ...container.render(innerWidth).map((line) => borderLine(line, width, accent)),
                  borderBottom(width, accent),
                ];
              },
              handleInput(data: string) {
                if (page === "list") {
                  if (data === "d") {
                    selected = active.find(
                      (process) => process.source === list.getSelectedItem()?.value,
                    );
                    if (selected !== undefined) page = "confirm";
                  } else list.handleInput(data);
                } else if (page === "detail") {
                  if (matchesKey(data, Key.escape)) page = "list";
                  else if (data === "d" && selected !== undefined) page = "confirm";
                  else if (data === "i" && selected?.sendInput !== undefined) page = "input";
                } else if (page === "input") {
                  if (matchesKey(data, Key.escape)) page = "detail";
                  else selected?.sendInput?.(data);
                } else if (data === "y" && selected !== undefined)
                  done({ source: selected.source });
                else if (data === "n" || matchesKey(data, Key.escape)) page = "detail";
                tui.requestRender();
              },
            };
          },
          {
            overlay: true,
            overlayOptions: { width: "75%", maxHeight: "80%", minWidth: 52 },
            onHandle: (handle) => {
              overlayHandle = handle;
            },
          },
        );
      } finally {
        disposeRefresh();
        stopDismissOnOutsidePress();
        if (refreshTimer !== undefined) clearInterval(refreshTimer);
      }
      if (action === null) return;
      const process = this.#active().find((candidate) => candidate.source === action.source);
      if (process !== undefined) await process.stop();
    }
  }
}

type OverlayMouseDispatch = (event: TuiMouseEvent) => { hit: boolean };
type MouseDispatchHost = { dispatchMouseToOverlay?: OverlayMouseDispatch };

function isDispatchHost(value: TUI): value is TUI & MouseDispatchHost {
  return "dispatchMouseToOverlay" in value && typeof value.dispatchMouseToOverlay === "function";
}

/**
 * Fullscreen mode sends a click outside an overlay to the layout underneath and never to the
 * overlay, and the renderer consumes mouse reports before extension input listeners see them.
 * Wrap the renderer's overlay dispatch instead: a left press that hits no overlay while ours has
 * focus runs `onPress`. Returns the cleanup that restores the original dispatch.
 */
function dismissOnOutsidePress(
  tui: TUI,
  isFocused: () => boolean,
  onPress: () => void,
): () => void {
  if (!isDispatchHost(tui)) return () => undefined;
  const host = tui;
  const original = host.dispatchMouseToOverlay;
  if (original === undefined) return () => undefined;
  const hadOwn = Object.hasOwn(host, "dispatchMouseToOverlay");
  const wrapped: OverlayMouseDispatch = (event) => {
    const result = original.call(host, event);
    if (!result.hit && event.type === "press" && event.button === "left" && isFocused()) {
      onPress();
      return { hit: true };
    }
    return result;
  };
  host.dispatchMouseToOverlay = wrapped;
  return () => {
    if (host.dispatchMouseToOverlay !== wrapped) return;
    if (hadOwn) host.dispatchMouseToOverlay = original;
    else delete host.dispatchMouseToOverlay;
  };
}

/** Render all active process kinds in one stable shared widget. */
export function renderProcessWidget(
  processes: readonly AgentIdeProcess[],
  width: number,
  theme: Theme,
): string[] {
  return createProcessWidget(processes, theme).render(width);
}

function createProcessWidget(
  processes: readonly AgentIdeProcess[],
  theme: Theme,
  onSelect?: (source: string) => void,
): Container {
  const container = new Container();
  if (processes.length === 0) return container;
  const accent = (text: string) => theme.fg("accent", text);
  container.addChild({
    invalidate() {},
    render: (width) => [
      borderTop("Agent IDE Processes", `${processes.length} active`, width, accent),
    ],
  });
  for (const [index, process] of processes.entries()) {
    container.addChild(
      new MouseRegion(
        {
          invalidate() {},
          render: (width) =>
            processSummary(process, theme).map((line) => borderLine(` ${line} `, width, accent)),
        },
        (event) => {
          if (onSelect === undefined || event.type !== "click" || event.button !== "left") return;
          onSelect(process.source);
          return { handled: true };
        },
      ),
    );
    if (index < processes.length - 1)
      container.addChild({
        invalidate() {},
        render: (width) => [borderLine("", width, accent)],
      });
  }
  container.addChild({
    invalidate() {},
    render: (width) => [borderBottom(width, accent)],
  });
  return container;
}

function borderTop(
  title: string,
  info: string,
  width: number,
  accent: (text: string) => string,
): string {
  if (width <= 1) return accent("╭");
  const inner = width - 2;
  const left = `─ ${title} `;
  const right = ` ${info} ─`;
  const fill = "─".repeat(Math.max(0, inner - visibleWidth(left) - visibleWidth(right)));
  return accent(`╭${truncateToWidth(`${left}${fill}${right}`, inner).padEnd(inner, "─")}╮`);
}
function borderLine(line: string, width: number, accent: (text: string) => string): string {
  if (width <= 1) return accent("│");
  const inner = width - 2;
  const clipped = truncateToWidth(line, inner);
  return `${accent("│")}${clipped}${" ".repeat(Math.max(0, inner - visibleWidth(clipped)))}${accent("│")}`;
}
function borderBottom(width: number, accent: (text: string) => string): string {
  return accent(width <= 1 ? "╰" : `╰${"─".repeat(width - 2)}╯`);
}

function processSummary({ terminal, title, description }: AgentIdeProcess, theme: Theme): string[] {
  if (terminal) return renderActiveTerminal(terminal, theme).split("\n");
  return [`${theme.fg("toolTitle", title)} · ${theme.fg("muted", description)}`];
}

function processDetail(process: AgentIdeProcess, theme: Theme): Component {
  return process.terminal
    ? renderTerminalResult(process.terminal, true, theme)
    : new Text(processSummary(process, theme).join("\n"), 0, 0);
}
