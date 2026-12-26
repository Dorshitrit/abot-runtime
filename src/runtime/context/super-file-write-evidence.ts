import type { ModelStepContextCompactionController } from "../model/model-step-port.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../request/execution-scope.js";
import type { RequestToolResult, RequestToolResultsView } from "./request-tool-results.js";
import { bindRequestToolResultsMessage, isRequestToolResultsMessageBoundToView } from "./request-tool-results-message-binding.js";
import { isSupervisorReceiptExecutionEligible, projectSupervisorReceipt } from "./semantic-compaction/supervisor-receipt-source.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import { readSuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";
import { visibleDependencyWrites } from "./super-visible-write-dependencies.js";

type FileWrites = Readonly<{ paths: readonly string[]; omitted: number }>;

const WRITE_GUIDANCE = "Each appliedFileWrites entry confirms writes at that step only. Omitted paths are unknown. Check uncertain targets before repeating work.";

function activeWriteConsumer(
  head: RoleCallLedgerHead, requestId: string, callId: string, sourceRevision: number,
): RoleCallFrame | undefined {
  if (head.state.requestId !== requestId || head.revision !== sourceRevision) return;
  if (head.state.activeCallId !== callId || !hasSuperContextContract(head.policy.authority, "supervisor")) return;
  const call = head.state.calls.find(frame => frame.callId === callId && frame.status === "active");
  if (call?.roleId === "worker" || call?.roleId === "supervisor") return call;
}

/** The direct lane contains own executions or the root's unmodified child receipts. */
function canShowWriteTargets(
  head: RoleCallLedgerHead, call: RoleCallFrame, execution: RoleCapabilityExecution, row?: RequestToolResult,
): boolean {
  if (!row || row.callId !== execution.callId || row.summaryProjection) return false;
  if (call.roleId === "worker") return execution.callId === call.callId && !!row.adapterResult;
  const receipt = { head, consumerCallId: call.callId, executionId: execution.executionId };
  if (!isSupervisorReceiptExecutionEligible(receipt)) return false;
  return JSON.stringify(row) === JSON.stringify(projectSupervisorReceipt(receipt));
}

/** A compacted receipt can retain the ID after its body has been removed. */
function hasVisibleWriteResult(row: RequestToolResult, call: RoleCallFrame): boolean {
  if (row.summaryProjection) return false;
  if (call.roleId === "worker") return !!row.adapterResult;
  return typeof row.summary === "string";
}

/** Host-confirmed targets are optional provider detail, never part of a stored result or checkpoint. */
export async function withSuperFileWriteEvidence(
  controller: ModelStepContextCompactionController,
  request: Pick<RequestExecutionScope, "requestId" | "toolResources">,
  input: Readonly<{ head?: RoleCallLedgerHead; callId: string; toolResults: RequestToolResultsView }>,
): Promise<ModelStepContextCompactionController> {
  const { head, callId, toolResults } = input;
  const read = request.toolResources?.readFileWrites;
  if (!read || !head) return controller;
  if (controller.projectOptionalProviderContext) return controller;
  const call = activeWriteConsumer(head, request.requestId, callId, toolResults.sourceRevision);
  if (!call) return controller;

  const binding = call.roleId === "worker" && call.dependencyResultRefs.length
    ? readSuperWorkerCompactionSidecar(toolResults) : undefined;
  const sidecar = binding?.head === head && binding.callId === callId ? binding : undefined;
  if (!toolResults.results.length && !sidecar) return controller;
  const visible = new Map(toolResults.results.map(row => [row.executionId, row]));
  const selected = new Set(sidecar?.eligibleExecutionIds);
  const writes = new Map<string, FileWrites>();
  for (const execution of head.state.capabilityExecutions) {
    const { executionId, exactResult } = execution;
    if (execution.status !== "settled" || exactResult?.kind !== "registered_tool_execution_result_v1") continue;
    const dependency = execution.callId !== callId && selected.has(executionId);
    if (!dependency && !canShowWriteTargets(head, call, execution, visible.get(executionId))) continue;
    const files = await read(exactResult.result.data);
    if (!files?.paths.length) continue;
    writes.set(executionId, files);
  }
  if (!writes.size) return controller;

  return {
    ...controller,
    projectOptionalProviderContext(messages) {
      const message = messages.find(candidate => isRequestToolResultsMessageBoundToView(candidate, toolResults));
      const packet: Pick<RequestToolResultsView, "results"> | undefined = message && JSON.parse(message.content);
      const direct = new Set(packet?.results
        .filter(row => (call.roleId !== "worker" || row.callId === callId) && hasVisibleWriteResult(row, call))
        .map(row => row.executionId));
      const dependencies = sidecar && visibleDependencyWrites(messages, sidecar);
      // After compaction only exact, still visible rows can carry optional detail.
      // Use whole paths as the budget unit. Prefer later receipts when space is tight.
      const admitted = [...writes].filter(([id]) => direct.has(id) || dependencies?.ids.has(id)).reverse();
      if (!admitted.length) return;
      return {
        rowCount: admitted.reduce((total, [, files]) => total + files.paths.length, 0),
        optionalCountFallback: true,
        render(retainedRows) {
          if (!retainedRows) return messages;
          const retained = new Map<string, FileWrites>();
          for (const [id, files] of admitted) {
            if (!retainedRows) break;
            const paths = files.paths.slice(0, retainedRows);
            retained.set(id, { paths, omitted: files.omitted + files.paths.length - paths.length });
            retainedRows -= paths.length;
          }
          const projected = dependencies?.render(retained) ?? messages;
          return projected.map((candidate, index) => {
            if (index === 0 && candidate.role === "system")
              return { ...candidate, content: candidate.content + "\n" + WRITE_GUIDANCE };
            if (candidate !== message || !packet) return candidate;
            const results = packet.results.map(row => direct.has(row.executionId) && retained.has(row.executionId)
              ? { ...row, appliedFileWrites: retained.get(row.executionId) } : row);
            return bindRequestToolResultsMessage(toolResults, JSON.stringify({ ...packet, results }));
          });
        },
      };
    },
  };
}
