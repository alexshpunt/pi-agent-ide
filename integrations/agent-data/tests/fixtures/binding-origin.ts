import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** A deterministic Herdr origin for real-Pi binding tests. */
export default function bindingOrigin(pi: ExtensionAPI): void {
  pi.events.on("herdr:bridge", (event: unknown) => {
    (event as { provide: (bridge: unknown) => void }).provide({
      origin: () => Promise.resolve({
        terminal: `workstation/${process.env.HC_TERMINAL_ID ?? "t42"}`,
        machine: "workstation",
      }),
    });
  });
}
