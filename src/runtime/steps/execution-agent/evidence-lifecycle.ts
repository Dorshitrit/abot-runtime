import type { ChatMessage } from "../../../model-gateway/types.js";
import { resolveExecutionCompactedSources } from "../../context/execution-compacted-evidence.js";
import { executionCompactionScopeId, projectExecutionCompactionObjective } from "../../context/execution-compaction-objective.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import { resolveRequestSteeringInbox, type RequestSteeringSnapshot } from "../../request/request-steering.js";
import { distinctLookupMessages } from "./retained-lookup-projection.js";

type RequestView = Pick<RequestExecutionSeed, "requestId" | "contextCompactionStore" | "requestSteering">;
type Finding = Readonly<{ key: string; receiptCount: number; message: ChatMessage; refs: readonly string[]; completed: boolean }>;
type Coverage = Readonly<{ ids: ReadonlySet<string>; checkpoint?: SemanticCompactionCheckpoint }>;
type EvidenceWindow = Readonly<{
  requestId: string; callId: string; steeringVersion: number;
  scopeId: string; checkpoint?: SemanticCompactionCheckpoint; covered?: Coverage;
  receipts: RoleCallLedgerHead["state"]["capabilityExecutions"];
  findings: readonly Finding[]; visible: readonly ChatMessage[];
  step: Readonly<{ activation: number; count: number; latest?: Finding; replay?: string }>;
}>;

// Original results belong to the ledger. A window holds only selected excerpts.
// The request store is shared across the decision and its separate authoring views.
const windows = new WeakMap<RequestView | NonNullable<RequestView["contextCompactionStore"]>, EvidenceWindow>();
const MAX_FINDINGS = 96;

// A new observation supersedes the plan. Prior work and findings are historical evidence.
// Inherited checkpoints remain passive under the shared steering boundary.
export const decisionEvidencePolicy = { onUncoveredEvidence: "historical_evidence" } as const;

export function isActiveExecutionAgent(head: RoleCallLedgerHead, call: RoleCallFrame): boolean {
  if (head.policy.authority.rootContractId !== "execution_agent" || head.state.phase !== "running") return false;
  if (head.state.activeCallId !== call.callId || head.state.rootCallId !== call.callId) return false;
  if (call.parentCallId !== null || call.status !== "active") return false;
  const root = head.state.calls.find(frame => frame.callId === call.callId);
  return root?.status === "active" && root.roleId === call.roleId && root.activationCount === call.activationCount;
}

/** A result can fit by itself but be replaced by a digest when the conversation fills up. */
function compactedResults(request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, steering: RequestSteeringSnapshot) {
  if (!request.contextCompactionStore || !head.state.capabilityExecutions.length) return;
  const compacted = resolveExecutionCompactedSources({
    requestId: request.requestId, callId: call.callId, store: request.contextCompactionStore,
    prompt: request.prompt, objective: projectExecutionCompactionObjective(request.prompt, steering.updates),
    updates: steering.updates, sourceRevision: head.revision,
    results: head.state.capabilityExecutions
      .filter(row => row.callId === call.callId && row.status === "settled")
      .map(row => ({ executionId: row.executionId, callId: row.callId, invocationAttempt: row.invocationAttempt,
        capabilityId: row.capabilityId, adapterResult: row.exactResult, assessment: row.assessment })),
  });
  if (!compacted) return;
  return { ids: new Set(compacted.sources.map(row => row.executionId)), checkpoint: request.contextCompactionStore.get(compacted.scopeId) };
}

function liveWindow(request: RequestView, callId: string, version: number) {
  const store = request.contextCompactionStore;
  const window = windows.get(store ?? request);
  if (!window || window.requestId !== request.requestId || window.callId !== callId ||
      window.steeringVersion !== version || window.checkpoint !== store?.get(window.scopeId)) return;
  if (request.requestSteering && request.requestSteering.snapshot().version !== version) return;
  if (window.covered?.checkpoint && window.covered.checkpoint !== store?.get(window.covered.checkpoint.scopeId)) return;
  return window;
}

function present(findings: readonly Finding[]) {
  return { findings, visible: distinctLookupMessages(findings.map(row => row.message)) };
}

/** Only the active ledger can advance the window. New observations invalidate
 * the last reply and negative searches. Verified excerpts last until compaction. */
function executionEvidenceWindow(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number,
): EvidenceWindow | undefined {
  if (request.requestId !== head.state.requestId || !isActiveExecutionAgent(head, call)) return;
  const current = liveWindow(request, call.callId, version);
  if (!current) return;
  const receipts = head.state.capabilityExecutions;
  if (current.step.activation > call.activationCount) return;
  if (current.receipts !== receipts && !current.receipts.every((receipt, i) => receipts[i] === receipt)) return;
  if (current.step.activation === call.activationCount && current.receipts.length === receipts.length) return current;
  const sameSources = receipts.length === current.receipts.length;
  const grounded = sameSources ? current.findings : current.findings.filter(row => row.refs.length);
  const advanced = { ...current, receipts, step: { activation: call.activationCount, count: 0 },
    ...(grounded.length === current.findings.length ? {} : present(grounded)) };
  windows.set(request.contextCompactionStore ?? request, advanced);
  return advanced;
}

/** Record a selection once. A replay is local to that selection, never an
 * instruction to revoke access to the inventory or discard other findings. */
export function recordEvidenceSelection(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number,
  key: string, resolve: (ids?: ReadonlySet<string>) => Omit<Finding, "key" | "receiptCount">,
) {
  if (request.requestId !== head.state.requestId || !isActiveExecutionAgent(head, call)) return;
  const steering = resolveRequestSteeringInbox(request.requestSteering).snapshot();
  if (steering.version !== version) return;
  const current = executionEvidenceWindow(request, head, call, version);
  if (!current && liveWindow(request, call.callId, version)) return; // A stale ledger cannot replace a newer view.
  const activation = call.activationCount;
  const count = current?.step.count ?? 0;
  const owner = request.contextCompactionStore ?? request;
  if (current?.step.latest?.key === key) {
    windows.set(owner, { ...current, step: { ...current.step, count: count + 1, replay: key } });
    return;
  }
  const covered = compactedResults(request, head, call, steering);
  const receiptCount = head.state.capabilityExecutions.length;
  const prior = current?.findings ?? [];
  const finding = prior.find(row => row.key === key && row.receiptCount === receiptCount)
    ?? { key, receiptCount, ...resolve(covered?.ids) };
  const findings = finding.completed ? [finding, ...prior.filter(row => row.key !== key)].slice(0, MAX_FINDINGS) : prior;
  const scopeId = current?.scopeId ?? executionCompactionScopeId({ callId: call.callId, prompt: request.prompt,
    objective: projectExecutionCompactionObjective(request.prompt, steering.updates) });
  windows.set(owner, {
    requestId: request.requestId, callId: call.callId, steeringVersion: version,
    scopeId, checkpoint: request.contextCompactionStore?.get(scopeId), covered,
    receipts: head.state.capabilityExecutions, step: { activation, count: count + 1, latest: finding },
    ...present(findings),
  });
}

/** Catalog availability depends on the active ledger and the step budget.
 * A trial checkpoint can offer its own sources without modifying the live window. */
export function evidenceInventory(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number,
  consumer: "decision" | "response", candidate?: Coverage,
) {
  if (request.requestId !== head.state.requestId || !isActiveExecutionAgent(head, call)) return;
  const steering = resolveRequestSteeringInbox(request.requestSteering).snapshot();
  if (steering.version !== version) return;
  const current = executionEvidenceWindow(request, head, call, version);
  const compacted = consumer === "decision" ? candidate ?? compactedResults(request, head, call, steering) : undefined;
  return {
    compacted,
    mayRead: (current?.step.count ?? 0) < head.policy.limits.maxCapabilityExecutions,
    refs: current?.findings.flatMap(row => row.refs) ?? [],
  };
}

/** Failed selections are guidance for this step only. Each author budgets
 * the same verified findings independently, without changing the window. */
export function selectedEvidence(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number,
  consumer: "decision" | "response",
) {
  const state = executionEvidenceWindow(request, head, call, version);
  const latest = consumer === "decision" ? state?.step.latest : state?.findings[0];
  const earlier = state?.visible.filter(message => message !== latest?.message) ?? [];
  const replay = consumer === "decision" ? state?.step.replay : undefined;
  return { latest: latest?.message, earlier, preferredRefs: [...new Set(state?.findings.flatMap(row => row.refs))],
    ...(replay && { replay }) };
}

/** Writers consume the verified window. They cannot advance it or grant themselves a source. */
export function writerLookupSelection(
  request: RequestView, call: Pick<RoleCallFrame, "callId" | "activationCount">, version: number, scopeId: string,
) {
  const window = liveWindow(request, call.callId, version);
  if (!window?.covered?.checkpoint || window.step.activation !== call.activationCount ||
      window.covered.checkpoint.scopeId !== scopeId) return;
  return { verifiedIds: window.covered.ids, visible: window.visible };
}
