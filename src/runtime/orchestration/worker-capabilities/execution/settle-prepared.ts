import {
  resolveRoleCallTransactions,
  type RoleCallLedger,
  type RoleCallLedgerHead,
  type RoleCallFrame,
} from "../../role-calls/index.js";
import {
  traceWorkerCapabilityExecutionStarted,
  traceWorkerCapabilityExecutionCompleted,
  traceWorkerCapabilityStateRejected,
  type WorkerCapabilityDiagnosticContext,
} from "../diagnostics.js";
import type { PreparedBoundInvocation } from "./invocation-preparation.js";
import { executePreparedAndNormalizeAdapter } from "./adapter-execution.js";
import {
  createTechnicalExecutionFailureResult,
  type CanonicalWorkerCapabilityExecution,
} from "./adapter-result-normalization.js";

type AdmittedGroup<TContext> = {
  ledger: RoleCallLedger;
  expectedHead: RoleCallLedgerHead;
  call: RoleCallFrame;
  invocations: readonly PreparedBoundInvocation<TContext>[];
  executionIds: readonly string[];
  batch: boolean;
  diagnostic: WorkerCapabilityDiagnosticContext;
};

/** Fresh and restored invocations share the same admission and receipt order. */
export async function settleAdmittedPreparedGroup<TContext>(params: AdmittedGroup<TContext>) {
  const transactions = resolveRoleCallTransactions(params.ledger);
  // Dispatch concurrently. Only the ledger updates queue behind the last acknowledged head.
  let head = Promise.resolve(params.expectedHead);
  function record(index: number, execution: CanonicalWorkerCapabilityExecution) {
    const executionId = params.executionIds[index]!;
    const { result, outcomeFingerprint } = execution;
    head = head.then(async (expectedHead) => {
      const settled = await transactions.settleCapabilityExecution({
        expectedHead,
        callId: params.call.callId,
        executionId,
        outcome: result.outcome,
        ...(outcomeFingerprint ? { outcomeFingerprint } : {}),
        ...(result.summary !== undefined ? { summary: result.summary } : {}),
        ...(result.content ? { content: result.content } : {}),
        ...(result.references ? { references: result.references } : {}),
        exactResult: result.exactResult,
      });
      if (!settled.ok) {
        traceWorkerCapabilityStateRejected(params.diagnostic, params.invocations[index]!.adapter.descriptor, {
          phase: "settle", executionId, issueCode: settled.issueCode,
        });
        throw new Error("worker_capability_settle_rejected:" + settled.issueCode);
      }
      return settled.commit.head;
    });
    return head.then(() => traceWorkerCapabilityExecutionCompleted(
      params.diagnostic,
      params.invocations[index]!.adapter.descriptor,
      result,
      executionId,
    ));
  }

  const dispatches = params.invocations.map(async (invocation, index) => {
    const executionId = params.executionIds[index]!;
    const descriptor = invocation.adapter.descriptor;
    traceWorkerCapabilityExecutionStarted(
      params.diagnostic,
      descriptor,
      executionId,
      invocation.intent?.length ?? 0,
      Object.keys(invocation.prepared.acceptedControls).length,
    );
    let execution: CanonicalWorkerCapabilityExecution;
    try {
      execution = await executePreparedAndNormalizeAdapter({
        prepared: invocation.prepared,
        descriptor,
        diagnostic: params.diagnostic,
        executionId,
      });
    } catch (error) {
      // Cancellation can arrive after an external change. Keep the uncertain
      // receipt and drain the other dispatched calls before propagating it.
      if (params.batch) await record(index, { result: createTechnicalExecutionFailureResult(error) });
      throw error;
    }
    await record(index, execution);
  });
  const outcomes = await Promise.allSettled(dispatches);
  const failure = outcomes.find(outcome => outcome.status === "rejected");
  if (failure) throw failure.reason;
  return Object.freeze({ executionIds: Object.freeze([...params.executionIds]) });
}
