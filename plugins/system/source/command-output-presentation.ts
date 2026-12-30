import type { ToolImplementationOutput } from "../../../src/plugin-sdk/index.js";
import type { SystemProcessResult, SystemTarget } from "../../../src/plugin-sdk/computer-access.js";

/** Count only the checked text delivered in this result. Capture sizes are bytes. */
export function withCommandStreams(
  receipt: ToolImplementationOutput,
  stdout: string,
  stderr: string,
): ToolImplementationOutput {
  const reference = `See stdout (${stdout.length} characters) and stderr (${stderr.length} characters).`;
  return {
    ...receipt,
    content: [receipt.content, reference].join("\n"),
    stdout,
    stderr,
    data: {
      ...receipt.data,
      summaryOmittedChars: { stdout: stdout.length, stderr: stderr.length },
    },
  };
}

/** Summarize the local process separately from the streams and write receipt. */
export function localCommandSummary(
  target: SystemTarget,
  result: SystemProcessResult,
  error?: string,
): string {
  const { workspace, spawnedProcess } = result;
  const lines = [
    `Command on ${target.id} (${target.transport}). Process status: ${result.status}. Exit code: ${result.exitCode ?? "unavailable"}.`,
    "Command completion alone does not verify the requested effect.",
  ];
  if (workspace) lines.push(
    `Isolated copy: ${workspace.includedFiles} files. Excluded entries: ${workspace.excludedInputs} at input and ${workspace.excludedOutputs} at export.`,
  );
  if (spawnedProcess) lines.push(
    `Spawned helper PID ${spawnedProcess.pid} in runtime OS namespace. The executable comes from spawn arguments.`,
  );
  // A blocked export must also be visible to readers of the summary alone.
  if (result.status === "output_failed" && error) lines.push(error);
  if (result.outputTruncated) lines.push("Raw stream capture truncated.");
  return lines.join("\n");
}
