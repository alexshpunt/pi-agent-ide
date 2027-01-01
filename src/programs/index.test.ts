import { expect, it, vi } from "vitest";

import { programsView } from "./index.ts";

function start(hasUI: boolean) {
  const ui = { notify: vi.fn(), setStatus: vi.fn() };
  const view = programsView({
    on: (_event: string, handler: (event: unknown, context: unknown) => void) => {
      handler({}, { hasUI, ui });
    },
  } as never);
  return { ui, view };
}

it("shows the installation in Pi", () => {
  const { ui, view } = start(true);
  expect(view.isVisible()).toBe(true);
  view.showProgress("Installing");
  view.showResult("Installed", "info");
  expect(ui.setStatus).toHaveBeenCalledWith(expect.anything(), "Installing");
  expect(ui.notify).toHaveBeenCalledWith("Installed", "info");
});

it("installs nothing in a Pi without a screen", () => {
  expect(start(false).view.isVisible()).toBe(false);
});
