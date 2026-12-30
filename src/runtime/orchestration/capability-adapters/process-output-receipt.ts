import { readToolProcessOutput } from "../../../plugin-contract/process-output.js";
import type { CanonicalToolExecutionResult } from "./result.js";

/** These counts describe the streams returned in this observation only.
 * They establish neither coverage of the underlying inputs nor task completion. */
export function processOutputReceipt(result: CanonicalToolExecutionResult) {
  const observation = readToolProcessOutput(result);
  if (!observation) return;
  const { stdout, stderr } = observation;
  const outputCharacters = stdout.characters + stderr.characters;
  return {
    // Preserve the detailed status already shown in compacted Worker evidence.
    processStatus: observation.reason ?? observation.status,
    ...(Number.isSafeInteger(result.exitCode) ? { exitCode: result.exitCode } : {}),
    outputReceived: outputCharacters > 0,
    outputCharacters,
    ...(stderr.characters ? { stderrCharacters: stderr.characters } : {}),
    outputTruncated: stdout.truncated || stderr.truncated,
  };
}
