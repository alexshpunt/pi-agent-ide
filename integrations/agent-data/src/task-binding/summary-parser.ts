export interface TaskStateActivity {
  kind: "current" | "waiting";
  text: string;
}

export interface TaskStateStep {
  text: string;
  done: boolean;
}

/** Extract only the explicit activity and Steps checklist from a task's State. */
export function parseTaskState(state: string): {
  activity: TaskStateActivity | null;
  steps: TaskStateStep[];
} {
  const lines = state.split(/\r?\n/);
  const first = /^(Current|Waiting for):\s*(.*?)\s*$/.exec(lines[0] ?? "");
  const activity: TaskStateActivity | null = first?.[2]
    ? { kind: first[1] === "Current" ? "current" : "waiting", text: first[2] }
    : null;

  const heading = lines.findIndex((line) => /^(?:#{1,6}\s+)?Steps\s*:?\s*$/.test(line));
  const steps: TaskStateStep[] = [];
  if (heading >= 0) {
    for (const line of lines.slice(heading + 1)) {
      if (!line.trim() && steps.length === 0) continue;
      const item = /^\s*(?:[-*+]\s+)?\[([ xX])\]\s+(.+?)\s*$/.exec(line);
      if (!item) break;
      steps.push({ text: item[2], done: item[1].toLowerCase() === "x" });
    }
  }
  return { activity, steps };
}
