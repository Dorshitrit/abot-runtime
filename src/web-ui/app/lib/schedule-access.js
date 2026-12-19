import { toolPermissionModeMeta } from "./tool-permission-mode.js";

// Shared by the creation receipt and the editor for future runs.
const explanations = Object.freeze({
  ask: "ABot can send reminders on its own. If a tool needs your approval, the task may wait or remain unfinished until you return.",
  full_access: "ABot can use tools and change files while you’re away. Some actions still need your approval.",
  full_plus: "ABot can run system commands and change files without asking, even while you’re away. Your computer’s permissions still apply.",
});

export function scheduleAccess(mode) {
  if (!Object.hasOwn(explanations, mode)) return null;
  return {
    label: toolPermissionModeMeta(mode).label,
    explanation: explanations[mode],
    warning: mode === "full_plus",
  };
}
