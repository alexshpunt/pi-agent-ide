import { Container } from "@earendil-works/pi-tui";

// Old sessions can contain visible notices. An empty component suppresses their content;
// Pi still adds its own spacer before every visible custom message.
export function hiddenNotice(): Container {
  return new Container();
}
