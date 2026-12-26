const START_ERRORS = new Set([
  "exec_sandbox_start_failed", "exec_sandbox_busy", "exec_sandbox_unavailable",
  "exec_sandbox_update_required", "exec_spawn_failed", "exec_cwd_inaccessible",
]);

/** Only terminal command events represent a process observation. Approval and preparation keep their own labels. */
export function commandActivity(message) {
  if (message.toolActivity) return message.toolActivity.command;
  const name = message.eventName || message.name || message.rawType || message.type;
  if (name !== "tool.completed" && name !== "tool.failed") return;
  if (!["exec", "exec_wait", "exec_cancel"].includes(message.tool)) return;
  const meta = message.meta || {};
  const hasExit = Number.isSafeInteger(meta.exitCode);
  const notStarted = !hasExit && (message.stage === "before_external_execution" ||
    START_ERRORS.has(meta.errorCode || message.error));
  return {
    generation: typeof message.generation === "string" ? message.generation : "",
    executionId: typeof message.executionId === "string" ? message.executionId : "",
    ...(hasExit ? { exitCode: meta.exitCode } : {}),
    ...(notStarted ? { notStarted: true } : {}),
    ...(typeof meta.processStatus === "string" ? { processStatus: meta.processStatus.slice(0, 48) } : {}),
  };
}

export function commandLabel(command) {
  if (command.notStarted) return "Not started";
  const facts = [];
  const count = command.appliedFiles;
  if (Number.isSafeInteger(count) && count >= 0)
    facts.push(`${count} file ${count === 1 ? "change" : "changes"} applied`);
  if (Number.isSafeInteger(command.exitCode)) facts.push(`Exit code ${command.exitCode}`);
  else if (command.processStatus) facts.push("Process " + command.processStatus.replaceAll("_", " "));
  return facts.join(" · ") || "No exit code recorded";
}
