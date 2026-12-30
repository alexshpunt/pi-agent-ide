import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";

import { editDrawing, provideEditRenderer } from "./edit-drawing.ts";

type Bus = ExtensionAPI["events"];

/** Pi gives each extension an own object for the same events. */
function ownView(bus: Bus): Bus {
  return {
    on: (channel, handler) => bus.on(channel, handler),
    emit: (...sent) => bus.emit(...sent),
  };
}

const panel = new Text("a diff", 0, 0);
const draw = ({ renderCall }: ReturnType<typeof editDrawing>) =>
  renderCall?.({}, {} as never, {} as never)
    .render(40)
    .join("")
    .trim();

test.each(["before", "after"])(
  "an edit has its look when the renderer loads %s the tool",
  (order) => {
    const bus = createEventBus();
    const provide = () => provideEditRenderer(ownView(bus), { renderCall: () => panel });
    if (order === "before") provide();
    const drawing = editDrawing(ownView(bus));
    if (order === "after") provide();
    expect(draw(drawing)).toBe("a diff");
  },
);

test("an edit without a renderer shows nothing", () => {
  expect(draw(editDrawing(createEventBus()))).toBe("");
});
