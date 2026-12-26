import { MODEL_STEPS } from "../../../shared/model-steps.js";
import { createModelStepCompactionController } from "../../context/model-step-compaction.js";
import { projectCheckpointMessages } from "../../context/model-step-compaction-projection.js";
import { readExecutionResultTextFields } from "../../context/execution-result-window.js";
import type { ModelStepContextCompactionController } from "../../model/model-step-port.js";
import { optionalWriterLookup, withWriterLookups } from "../../steps/execution-agent/writer-lookup-evidence.js";
import { createExecutionHistoryReferenceCompactionController } from "../../context/session-memory/execution-reference-memory.js";
import type { FilePayloadInput } from "./binding.js";
import type { buildFilePayloadInput, FilePayloadRequest } from "./context.js";

export function filePayloadScopeId(input: FilePayloadInput) {
  return `payload:${input.call.callId}:${input.executionId}:0`;
}

/** A file preparation keeps its own continuation; root evidence is reused separately. */
export function createFilePayloadCompactionController(
  request: FilePayloadRequest,
  input: FilePayloadInput,
  projection: ReturnType<typeof buildFilePayloadInput>,
): ModelStepContextCompactionController {
  const modelStep = MODEL_STEPS.EXECUTION_FILE_PAYLOAD_RAW;
  const searchable = new Set(projection.results
    .filter(row => readExecutionResultTextFields(row.adapterResult).some(field => field.text.length))
    .map(row => row.executionId));
  const hasRootText = projection.compacted?.sources.some(source => searchable.has(source.executionId));
  const folded = new WeakSet<object>();
  const active = createModelStepCompactionController(request, {
    call: { roleId: "root", callId: input.call.callId, objective: input.authoringObjective! },
    consumer: modelStep,
    allowedConsumers: [modelStep],
    scopeId: filePayloadScopeId(input),
    // The writer can itself compact a previously complete result during admission.
    projectCheckpointMessages(messages, scope, checkpoint, overrides, superOwned, record, options) {
      const hasText = checkpoint.sourceDigests.some(({ sourceRef }) =>
        sourceRef.startsWith("payload-result:") && searchable.has(sourceRef.slice("payload-result:".length)));
      return projectCheckpointMessages(messages, scope, checkpoint, overrides, superOwned, message => {
        if (hasText) folded.add(message);
        record?.(message);
      }, options);
    },
    sourceRevision: Math.max(input.call.activationCount, input.settledCapabilityResults.length),
    resultSourceOverrides: projection.resultSourceOverrides,
    hasVerifiedCompactedEvidence: projection.hasVerifiedCompactedEvidence,
  });
  const controller = createExecutionHistoryReferenceCompactionController(request, projection.historyMemory, active);
  const writer = withWriterLookups(request, input.call, input.requestSteering!.version, projection, controller);
  return {
    ...writer,
    projectOptionalProviderContext(messages) {
      const existing = writer.projectOptionalProviderContext?.(messages);
      return hasRootText || messages.some(message => folded.has(message))
        ? optionalWriterLookup(messages, existing, projection.offerLookup) : existing;
    },
  };
}
