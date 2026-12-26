import { formatCompactionProgress, type CompactionProgress, type CompactionProgressObserver } from "./context-compaction-progress.js";
import type { RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { resolveRequestBudgetInputTokens } from "../context/request-context-budget.js";
import { traceDebug } from "../observability/debug-logger.js";
import type {
  ModelStepCompactionScope,
  ModelStepContextCompactionPreparation,
} from "./context-compaction-contracts.js";

export type ContextCompactionIdentity = Readonly<{
  requestId: string;
  invocationId: string;
  modelStep: string;
  profileId: string;
  provider: string;
  model: string;
  modelInvocationScope?: string;
}>;

type CommittedStage = Pick<
  ModelStepContextCompactionPreparation,
  "scopeId" | "sourceRevision" | "coveredSourceCount"
> & Readonly<{ compactionScope: ModelStepCompactionScope }>;

/** One external lifecycle with one receipt per confirmed checkpoint. */
export class ContextCompactionDiagnostics {
  private observationVersion = 0;
  private state: "pending" | "open" | "closed" = "pending";
  private readonly committedStages: CommittedStage[] = [];

  constructor(
    private readonly identity: ContextCompactionIdentity,
    private readonly before: RequestMessagesBudgetAssessment,
    private readonly firstScope: ModelStepCompactionScope | undefined,
    private readonly onEvent?: (
      name: string,
      extra?: Record<string, unknown>,
    ) => void,
    private readonly reason = "context_window_threshold",
  ) {}

  start(): void {
    this.state = "open";
    this.onEvent?.("context.compaction.started", {
      ...this.base(),
      stage: "context_compaction",
      phase: "started",
      reason: this.reason,
      compactionScope: this.firstScope,
    });
  }

  observePreparation(
    stage: Readonly<{ compactionScope: ModelStepCompactionScope; scopeId: string }>,
    attempt: number,
  ): CompactionProgressObserver {
    const version = ++this.observationVersion;
    let latest: CompactionProgress | undefined;
    return (progress) => {
      if (this.state !== "open") return;
      if (version !== this.observationVersion) return;
      if (progress.step === "checking" && !latest) return;
      const observation = progress.step === "checking" ? { ...latest, ...progress } : progress;
      latest = observation;
      try {
        this.onEvent?.("context.compaction.progress", {
          ...this.base(), ...observation,
          compactionScope: stage.compactionScope, scopeId: stage.scopeId,
          stage: "context_compaction", phase: "progress", attempt,
          progressAt: Date.now(),
          status: formatCompactionProgress(observation, stage.compactionScope, attempt),
        });
      } catch (error: unknown) {
        this.trace("progress_delivery_failed", { issueCode: compactionIssueCode(error) });
      }
    };
  }

  trace(event: string, extra: Record<string, unknown>): void {
    traceDebug("runtime.context", `compaction.${event}`, {
      ...this.base(),
      ...extra,
    });
  }

  recordCommit(
    compactionScope: ModelStepCompactionScope,
    { scopeId, sourceRevision, coveredSourceCount }: ModelStepContextCompactionPreparation,
  ): void {
    this.committedStages.push({ compactionScope, scopeId, sourceRevision, coveredSourceCount });
  }

  get committedScopes(): ModelStepCompactionScope[] {
    return this.committedStages.map((stage) => stage.compactionScope);
  }

  complete(assessment: RequestMessagesBudgetAssessment): void {
    this.state = "closed";
    this.onEvent?.("context.compaction.completed", {
      ...this.base(),
      stage: "context_compaction",
      phase: "completed",
      reason: this.reason,
      // Existing consumers read the first checkpoint at the top level.
      ...this.committedStages[0],
      committedStages: this.committedStages,
      afterInputTokens: resolveRequestBudgetInputTokens(assessment.budget),
      afterUsedContextPercent: assessment.budget.usedContextPercent,
    });
  }

  fail(error: unknown, reason: string, extra: Record<string, unknown>): void {
    const issueCode = compactionIssueCode(error);
    this.trace("failed", { reason, issueCode, ...extra });
    if (this.state !== "open") return;
    this.state = "closed";
    try {
      this.onEvent?.("context.compaction.failed", {
        ...this.base(),
        stage: "context_compaction",
        phase: "failed",
        reason,
        compactionScope: this.firstScope,
        issueCode,
        committedStages: this.committedStages,
      });
    } catch (deliveryError: unknown) {
      // Diagnostic delivery must not interrupt admission or replace its original failure.
      this.trace("failure_delivery_failed", {
        issueCode: compactionIssueCode(deliveryError),
      });
    }
  }

  private base(): Record<string, unknown> {
    return {
      ...this.identity,
      contextWindowTokens: this.before.budget.contextWindowTokens,
      beforeInputTokens: resolveRequestBudgetInputTokens(this.before.budget),
      beforeUsedContextPercent: this.before.budget.usedContextPercent,
      triggerInputTokens: this.before.budget.compactionTriggerInputTokens,
      availableInputTokens: this.before.budget.availableInputTokens,
    };
  }
}

export function compactionIssueCode(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  if (typeof error === "string") return error.slice(0, 200);
  return "unknown_error";
}

export function compactionMeasurement(
  assessment: RequestMessagesBudgetAssessment,
) {
  const actual = assessment.budget.measuredInputTokens !== undefined;
  return {
    measurement: actual ? "actual" : "estimated",
    source: actual ? "provider_input_token_count" : "runtime_token_estimator",
  };
}
