import type { FeatureFlag } from "./feature-flags.ts";

/** Flag behind the problem-report panel; the problem reporter and the settings both name it. */
export const PROBLEM_REPORTS_FLAG = "pi-agent-ide-problem-reports";

/** Built-in boolean options that also exist as Pi CLI flags, in their registration order. */
export const AGENT_IDE_FLAGS: readonly FeatureFlag[] = [
  {
    id: "pi-agent-ide-developer-mode",
    name: "Developer mode",
    description: "Enable development commands, including manual setup-hint previews.",
    default: false,
  },
  {
    id: "pi-agent-ide-no-animations",
    name: "Static edit previews",
    group: "ui",
    description: "Show edit results immediately, without animated playback.",
    default: false,
  },
  {
    id: "pi-agent-ide-no-post-processing",
    name: "Skip automatic post-processing",
    description:
      "Skip automatic formatting and diagnostics after edits. Explicit diagnostic reads still work.",
    default: false,
  },
  {
    id: "pi-agent-ide-no-diagnostic-buffer",
    name: "Immediate diagnostic notices",
    description:
      "Send findings immediately instead of combining reports received over five seconds.",
    group: "ui",
    default: false,
  },
  {
    id: "pi-agent-ide-code-review",
    name: "Jev code review",
    description:
      "Review saved edit fragments against project YAML rules in the background. Sends code to a connected Jev provider.",
    default: false,
  },
  {
    id: "pi-agent-ide-code-review-capture",
    name: "Capture code-review rules",
    description:
      "Use the packaged skill to propose reusable rules from user review feedback. Save only after confirmation.",
    default: false,
  },
  {
    id: PROBLEM_REPORTS_FLAG,
    name: "Problem reports",
    description:
      "After an internal Pi Agent IDE error, offer a prefilled GitHub issue above the editor. Nothing is sent until you submit it.",
    group: "ui",
    default: true,
  },
];

/** Boolean settings that are not Pi CLI flags: operation confirmations read at the time of each request. */
export const AGENT_IDE_SETTING_FLAGS: readonly FeatureFlag[] = [
  {
    id: "pi-agent-ide-yolo",
    name: "YOLO: allow all operations",
    description:
      "Skip existing operation confirmation dialogs unless an extension explicitly disables its YOLO setting. Safety checks and remote permissions still apply.",
    default: false,
    labels: { on: "on", off: "off" },
  },
  {
    id: "pi-agent-ide-filesystem-yolo",
    name: "YOLO: filesystem operations",
    description:
      "Skip filesystem operation confirmations. Default inherits common YOLO; Off disables persistent permission, not remembered session grants. Protected paths stay protected.",
    default: false,
    labels: { on: "on", off: "off" },
  },
];
