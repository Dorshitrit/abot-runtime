import { MODEL_STEPS } from "../../../shared/model-steps.js";
import { projectConfiguredStepMessages } from "../../config/runner/step-instructions.js";
import type { CompactionProgressObserver } from "../../model/context-compaction-progress.js";
import { createModelContextAssessment } from "../../model/model-context-assessment.js";
import { resolveModelContextAdmission } from "../../model/model-context-budget.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveOutputIncompleteError } from "../../model/provider-completion.js";
import type { BoundRequestModelInvocationContext } from "../../request/contracts.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import {
  createSemanticCompactionSourceSlice,
  type SemanticCompactionUtf8Boundary,
} from "../semantic-compaction/chunking.js";
import type { SemanticCompactionSource } from "../semantic-compaction/contracts.js";
import { createSuperCompactionCapsule } from "./capsule.js";
import { buildSuperWholeSourceInstructions } from "./instructions.js";
import { parseSuperWholeSourceOutput, SUPER_WHOLE_SOURCE_FORMAT } from "./whole-source-format.js";
import { formatSuperSourceDigest } from "./window-merge.js";

type WholeSourceInput = Omit<Parameters<typeof createSuperCompactionCapsule>[0], "sourceSlice"> & Readonly<{
  request: BoundRequestModelInvocationContext;
  digestCharacters: number;
  source: SemanticCompactionSource;
  boundaries: readonly SemanticCompactionUtf8Boundary[];
  continuationMaxCharacters?: number;
  onProgress?: CompactionProgressObserver;
  boundSteeringVersion?: number;
}>;

/** A new active source can author both outputs at once if its full envelope fits. */
export async function compactSuperWholeSourceIfItFits(input: WholeSourceInput) {
  if (input.continuationMaxCharacters === undefined) return undefined;
  const { request, boundSteeringVersion } = input;
  const sourceSlice = createSemanticCompactionSourceSlice({
    source: input.source,
    boundaries: input.boundaries,
    startBoundaryIndex: 0,
    endBoundaryIndex: input.boundaries.length - 1,
  });
  const modelStep = MODEL_STEPS.SUPER_COMPACTION_WHOLE_SOURCE;
  const format = SUPER_WHOLE_SOURCE_FORMAT;
  const messages = [
    {
      role: "system" as const,
      content: buildSuperWholeSourceInstructions(input.digestCharacters, input.continuationMaxCharacters),
    },
    ...createSuperCompactionCapsule({ ...input, sourceSlice }),
  ];
  const invocation = { modelStep, format, contextRetention: "exact" as const, boundSteeringVersion };
  const admission = resolveModelContextAdmission({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep,
    requestFormat: format,
    modelPolicy: request.modelPolicy,
    modelPreference: request.modelPreference,
    reasoningPreference: request.reasoningPreference,
  });
  const steering = resolveRequestSteeringInbox(request.requestSteering);
  const { assess } = createModelContextAssessment({
    request,
    admission,
    params: invocation,
    assertCurrent() {
      request.abortSignal.throwIfAborted();
      assertBoundModelStepSteeringCurrent(steering, boundSteeringVersion);
    },
  });
  const projected = projectConfiguredStepMessages({ runnerConfig: request.runnerConfig, modelStep, messages });
  if (!(await assess(projected.messages)).fits) return undefined;

  const result = await request.modelSteps.invoke({
    ...invocation,
    messages,
    timeoutReason: "super_compaction_timeout",
    accept(text, diagnostics, signal) {
      signal.throwIfAborted();
      const incomplete = resolveOutputIncompleteError(diagnostics, modelStep);
      if (incomplete) throw incomplete;
      return parseSuperWholeSourceOutput(text);
    },
  });
  input.onProgress?.({
    step: "processing",
    completedBytes: sourceSlice.range.endByteExclusive,
    totalBytes: sourceSlice.range.totalBytes,
  });
  return Object.freeze({
    digest: formatSuperSourceDigest(sourceSlice.range, result.digest),
    continuation: result.continuation,
  });
}
