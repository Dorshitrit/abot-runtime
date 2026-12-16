import type { ChatMessage } from "../../../model-gateway/types.js";
import { isExecutionSessionMemoryScope } from "../../../sessions/memory/checkpoint-scope.js";
import { readExecutionToolObservation } from "../../../sessions/memory/execution-observation.js";
import { projectVisibleExecutionHistoryContent } from "../../context/session-memory/visible-execution-history.js";
import type { RequestHistoryMessage } from "../../context/request-context-contracts.js";
import { isKnowledgeSkillStorageFailure } from "../../knowledge-skills/personal-contracts.js";
import { isSuccessfulCoreSkillRead } from "../../knowledge-skills/read-evidence.js";
import type { KnowledgeSkillDocument, KnowledgeSkillMetadata } from "../../knowledge-skills/store.js";
import { normalizeCapabilityAdapterResult } from "../../orchestration/capability-adapters/result.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { isRecord } from "../../validation/strict-record.js";
import { buildExecutionCapabilityResultMessage } from "./capability-result-context.js";

type SkillSource = { content: string; role: "assistant" | "tool"; documents: KnowledgeSkillDocument[] };

/** Only original, request-bound observations can establish that the document is present. */
function historySources(request: RequestExecutionScope, history: readonly RequestHistoryMessage[]): SkillSource[] {
  const snapshot = request.sessionMemory?.snapshot?.();
  if (!snapshot || !isExecutionSessionMemoryScope(snapshot.scope) || snapshot.scope !== snapshot.source.scope) return [];
  const retained = new Map(history.map(message => [message.id, message]));
  const sources: SkillSource[] = [];
  for (const message of snapshot.source.historyMessages) {
    const projected = retained.get(message.id);
    if (message.role !== "assistant" || projected?.role !== "assistant") continue;
    const observation = readExecutionToolObservation(message);
    if (!observation) continue;
    for (const row of observation.results) {
      if (!isRecord(row) || row.representation !== "original" || row.outcome !== "succeeded") continue;
      if (row.capabilityId !== "read_skill" && row.capabilityId !== "read_skills") continue;
      const adapter = normalizeCapabilityAdapterResult(row.adapterResult);
      if (!adapter.ok || !isSuccessfulCoreSkillRead(row.capabilityId, row.outcome, adapter.value)) continue;
      if (adapter.value.kind !== "registered_tool_execution_result_v1" || projected.content !== projectVisibleExecutionHistoryContent(message)) continue;
      sources.push({ role: "assistant", content: projected.content, documents: readDocuments(adapter.value.result.content) });
    }
  }
  return sources;
}

function readDocuments(output: string): KnowledgeSkillDocument[] {
  let data: unknown;
  try { data = JSON.parse(output); } catch { return []; }
  if (!isRecord(data)) return [];
  const rows: unknown[] = Array.isArray(data.skills) ? data.skills : [data];
  return rows.flatMap(row => {
    if (!isRecord(row) || typeof row.skillId !== "string" || typeof row.name !== "string" || typeof row.content !== "string") return [];
    if (row.source !== undefined && row.source !== "personal" && row.source !== "system") return [];
    if (row.revision !== undefined && typeof row.revision !== "number") return [];
    return [{ skillId: row.skillId, name: row.name, content: row.content, source: row.source,
      revision: row.revision, description: typeof row.description === "string" ? row.description : "" }];
  });
}

/** Bind once per decision. Recheck visibility on every budget candidate, including after compaction. */
export function createSkillCatalogProjection(params: {
  request: RequestExecutionScope;
  head: RoleCallLedgerHead;
  callId: string;
  history: readonly RequestHistoryMessage[];
  skills: readonly KnowledgeSkillMetadata[];
  catalog: string;
  standalone?: ChatMessage;
  render(ids: ReadonlySet<string>): string;
}) {
  const store = params.request.knowledgeSkillStore;
  if (!store?.matchingDocuments || !params.skills.length) return;
  const sources = historySources(params.request, params.history);
  for (const execution of params.head.state.capabilityExecutions) {
    if (execution.callId !== params.callId || execution.status !== "settled") continue;
    const result = execution.exactResult;
    if (!isSuccessfulCoreSkillRead(execution.capabilityId, execution.outcome, result)) continue;
    if (result?.kind !== "registered_tool_execution_result_v1") continue;
    // A clipped result, summary or lookup excerpt cannot match the full native receipt.
    const full = buildExecutionCapabilityResultMessage(params.head, execution, "model");
    sources.push({ role: "tool", content: full.content, documents: readDocuments(result.result.content) });
  }
  if (!sources.length) return;
  const available = new Set(params.skills.map(skill => skill.skillId));
  const candidates = sources.flatMap(source => source.documents.filter(doc => available.has(doc.skillId)));
  if (!candidates.length) return;
  let current: Set<KnowledgeSkillDocument>;
  try { current = new Set(store.matchingDocuments(candidates)); }
  catch (error) {
    if (isKnowledgeSkillStorageFailure(error)) return;
    throw error;
  }
  if (!current.size) return;
  return (messages: readonly ChatMessage[]): readonly ChatMessage[] => {
    const index = params.standalone ? messages.indexOf(params.standalone) : 0;
    const catalog = messages[index];
    if (catalog?.role !== "system" || !catalog.content.startsWith(params.catalog)) return messages;
    const visible = new Set<string>();
    for (const source of sources) {
      if (!messages.some(message => message.role === source.role && message.content === source.content)) continue;
      for (const doc of source.documents) if (current.has(doc)) visible.add(doc.skillId);
    }
    if (!visible.size) return messages;
    const view = [...messages];
    view[index] = { ...catalog, content: params.render(visible) + catalog.content.slice(params.catalog.length) };
    return view;
  };
}
