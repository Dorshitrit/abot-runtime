import type { SessionThinkingTraceEntry } from "../../sessions/types.js";
import { completionDisplayFields, type OutputStopReason } from "../../shared/completion-disposition.js";
import { throwIfRequestCancelled } from "../request/cancellation.js";
import type { AgentMode } from "../../shared/types.js";
import type { EventSink } from "../ports.js";
import { finalizeResponse } from "../orchestration/final-response/finalization.js";
import { RequestLifecycle } from "../orchestration/lifecycle/request-lifecycle.js";
import type {
  RequestObservation,
  RequestOutputTextMode,
  RequestCompletionDisposition,
} from "../request/result.js";
import type { RequestSessionStore } from "../request/session-store.js";
import type {
  LongTermMemoryService,
  MemoryCandidate,
} from "../long-term-memory/contracts.js";
import { scheduleFinalResponseMemory } from "../long-term-memory/finalization.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { SessionTerminalMessage } from "../../sessions/request-lifecycle/contracts.js";
import type { TurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";
import type { SessionReference } from "../../shared/session-references.js";

type RequestFinalizationResult =
  | { status: "completed"; output: string }
  | { status: "failed" };

export function failRequest(params: {
  events: EventSink;
  error: string;
  details?: Record<string, unknown>;
}): void {
  params.events.event("thinking.completed");
  params.events.failed(params.error, params.details);
}

export async function finalizeRequest(params: {
  rawOutput: string;
  projectReplyReferences?: (text: string, signal: AbortSignal) =>
    Promise<{ output: string; sessionReferences?: readonly SessionReference[] }>;
  outputStopReason?: OutputStopReason;
  disposition?: RequestCompletionDisposition;
  outputTextMode?: RequestOutputTextMode;
  events: EventSink;
  lifecycle: RequestLifecycle;
  claimFinalization?: () => void;
  sessionStore: Pick<RequestSessionStore, "appendMessage">;
  sessionId: string;
  requestId: string;
  agentMode: AgentMode;
  thinkingTrace?: SessionThinkingTraceEntry[];
  finalObservation?: RequestObservation;
  executionReceipt?: TurnExecutionReceipt;
  memoryCandidates?: readonly MemoryCandidate[];
  longTermMemory?: LongTermMemoryService;
  composeInvalidFinalOutput?: () => Promise<string>;
  persistResponse?: (message: SessionTerminalMessage) => Promise<void>;
}): Promise<RequestFinalizationResult> {
  throwIfRequestCancelled(params.lifecycle.signal);
  const hasValidFinalOutput = params.rawOutput.trim().length > 0;
  if (!hasValidFinalOutput) {
    params.lifecycle.signal.throwIfAborted();
    traceDebug("runtime.request", "final_output.invalid", {
      requestId: params.requestId,
      code: "invalid_final_output",
      reason: "empty_final_output",
      stage: "chat_finalization",
      disposition: "degraded_authoring",
    });
  }
  const text = await resolveFinalizationOutput(
    params.rawOutput,
    params.outputTextMode,
    params.lifecycle.signal,
    params.composeInvalidFinalOutput,
  );
  const { output, sessionReferences } =
    hasValidFinalOutput && params.disposition !== "blocked" && params.projectReplyReferences
      ? await params.projectReplyReferences(text, params.lifecycle.signal)
      : { output: text };
  params.lifecycle.signal.throwIfAborted();
  const finalObservation = hasValidFinalOutput
    ? params.finalObservation
    : undefined;
  const executionReceipt = hasValidFinalOutput
    ? params.executionReceipt
    : undefined;
  const memoryCandidates = hasValidFinalOutput
    ? params.memoryCandidates
    : undefined;

  params.lifecycle.markProgress("valid_final_output");
  const finalizationState = { stage: "finalization" };
  params.lifecycle.updateState(finalizationState);
  params.events.runtimeState(finalizationState);
  throwIfRequestCancelled(params.lifecycle.signal);
  params.claimFinalization?.();
  await finalizeResponse({
    ...(params.persistResponse
      ? { persistResponse: params.persistResponse }
      : {}),
    events: params.events,
    sessionStore: params.sessionStore,
    sessionId: params.sessionId,
    requestId: params.requestId,
    agentMode: params.agentMode,
    output,
    ...(sessionReferences ? { sessionReferences } : {}),
    ...completionDisplayFields(params.disposition, hasValidFinalOutput ? params.outputStopReason : undefined),
    grounding: "conversation",
    thinkingTrace: params.thinkingTrace,
    ...(finalObservation
      ? {
          observationMeta: finalObservation.observationMeta,
          observationContent: finalObservation.observationContent,
        }
      : {}),
    ...(executionReceipt ? { executionReceipt } : {}),
    afterPersist: () =>
      scheduleFinalResponseMemory({
        service: params.longTermMemory,
        candidates: memoryCandidates,
        requestId: params.requestId,
        sessionId: params.sessionId,
        onEvent: params.events.event.bind(params.events),
      }),
  });

  return { status: "completed", output };
}

async function resolveFinalizationOutput(
  rawOutput: string,
  outputTextMode: RequestOutputTextMode | undefined,
  signal: AbortSignal,
  composeInvalidFinalOutput: (() => Promise<string>) | undefined,
): Promise<string> {
  const hasValidFinalOutput = rawOutput.trim().length > 0;
  if (hasValidFinalOutput) {
    return outputTextMode === "exact" ? rawOutput : rawOutput.trim();
  }
  const canComposeInvalidFinalOutput = composeInvalidFinalOutput !== undefined;
  if (!canComposeInvalidFinalOutput) throw new Error("invalid_final_output");
  const authored = await composeInvalidFinalOutput();
  signal.throwIfAborted();
  const hasValidDegradedOutput = authored.trim().length > 0;
  if (!hasValidDegradedOutput) throw new Error("invalid_final_output");
  return outputTextMode === "exact" ? authored : authored.trim();
}
