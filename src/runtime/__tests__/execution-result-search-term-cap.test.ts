import { afterEach, beforeEach, expect, test } from "vitest";
import { projectAnthropicFormat, projectOllamaFormat, projectOpenAIResponsesFormat } from "../../model-gateway/structured-output/projection.js";
import { estimateTextTokens } from "../context/token-estimator.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { FILE_LOOKUP_INSTRUCTIONS } from "../request/execution-file-payload/lookup.js";
import { createFilePayloadOutputProtocol, parseFilePayloadOutput } from "../request/execution-file-payload/output.js";
import { encodeExecutionAgentAuditObjective, EXECUTION_AGENT_AUDITOR_EXECUTOR } from "../steps/auditor-decision/index.js";
import { searchRetainedResultText, type RetainedLookupResult } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { createRetainedResultFixture, saveDigest } from "./support/retained-result-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const fact = "quartz-915";
const counts = [4, 5, 6];
const keys = Array.from({ length: 6 }, (_, i) => `entry-${i}=`);
const visibleLimit = /\b(?:4|four|10|ten)\s+(?:independent |search )?(?:terms|alternatives|literals)\b/i;
type Hit = { text: string; queryIndexes?: number[] };

async function source(count: number, crowded: boolean) {
  // Keep both the source and the location of the last match fixed as the query grows.
  const extras = Array.from({ length: Math.max(0, count - keys.length) }, (_, i) => `absent-${i}`);
  const query = [...extras, ...keys.slice(-count)];
  const earlier = keys.slice(0, -1).map(key => key + "pending\n--\n").join("");
  const stdout = earlier.repeat(crowded ? 2000 : 1) + keys.at(-1) + fact;
  const f = await createRetainedResultFixture({ stdout });
  saveDigest(f);
  const search = (terms: string[]) => searchRetainedResultText(
    f.head, f.call, { tokens: 16_000 }, { query: terms }, new Set([f.executionId]),
  );
  return { f, query, search };
}

function verifyHits(result: RetainedLookupResult, terms: string[], crowded: boolean) {
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.truncated).toBe(crowded);
  expect(result.outputCoverage).toEqual(terms.map((key, i) =>
    !keys.includes(key) ? "none" : crowded && i < terms.length - 1 ? "partial" : "complete"));
  const lines = result.matches.flatMap<Hit>(match => "lines" in match ? match.lines : [match]);
  for (const [index, key] of terms.entries()) {
    const hits = lines.filter(row => row.queryIndexes?.includes(index));
    expect(hits.length > 0).toBe(keys.includes(key));
    for (const hit of hits) expect(hit.text).toContain(key);
  }
  expect(lines.find(row => row.text.includes(fact))?.queryIndexes).toEqual([terms.length - 1]);
  expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(840);
}

test.each(counts)("all %i hits fit the excerpt budget even in two separate receipts", async count => {
  const { search, query } = await source(count, false);
  const first = search(query.slice(0, 3));
  const last = search(query.slice(3));
  expect(first).toMatchObject({ status: "searched", outputCoverage: ["complete", "complete", "complete"] });
  expect(JSON.stringify(first)).not.toContain(fact);
  verifyHits(last, query.slice(3), false);
  expect(estimateTextTokens(JSON.stringify([first, last]))).toBeLessThan(840);
});

test("a four-term control on a crowded source reports omissions and preserves the last fact", async () => {
  const { search, query } = await source(4, true);
  verifyHits(search(query), query, true);
});

test("file lookups keep the limit local and reject the whole oversized frame", () => {
  const protocol = createFilePayloadOutputProtocol(true);
  const frame = (query: string[]) => protocol.lookupPrefix! +
    JSON.stringify({ action: "search_result_text", query }) + protocol.suffix;
  const terms = Array.from({ length: 10 }, (_, i) => `section-${i}`);
  expect(FILE_LOOKUP_INSTRUCTIONS).not.toMatch(visibleLimit);
  expect(parseFilePayloadOutput(frame(terms), protocol)).toEqual({ action: "search_result_text", query: terms });
  expect(() => parseFilePayloadOutput(frame([...terms, "extra"]), protocol)).toThrow("payload_model_output_invalid");
});

test.each([" ", "\n"])("ten terms keep exact coverage with separator %j", async separator => {
  const terms = Array.from({ length: 10 }, (_, i) => `section-${i}`);
  const f = await createRetainedResultFixture({ stdout: terms.join(separator) });
  const result = searchRetainedResultText(f.head, f.call, { tokens: 16_000 }, { query: terms }, new Set([f.executionId]));
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.truncated).toBe(separator === "\n");
  const hits = result.matches.flatMap<Hit>(match => "lines" in match ? match.lines : [match]);
  expect(hits).toHaveLength(separator === "\n" ? 8 : 1);
  for (const hit of hits) {
    expect(hit.queryIndexes).toEqual(terms.flatMap((term, index) => hit.text.includes(term) ? [index] : []));
  }
  expect(result.outputCoverage).toEqual(terms.map((term, index) =>
    hits.some(hit => hit.text.includes(term) && hit.queryIndexes?.includes(index)) ? "complete" : "partial"));
  expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(840);
});

const cases = [...counts, 10, 11].flatMap(count => [false, true].map(crowded => ({ count, crowded })));
test.each(cases)("the auditor repairs only over-limit queries ($count literals, crowded=$crowded)", async ({ count, crowded }) => {
  const { f, search, query } = await source(count, crowded);
  const criterionIds = ["request_completion"];
  const head = await f.commit({
    authority: "active_role", type: "open_child", callerCallId: f.call.callId,
    roleId: "reviewer", objective: encodeExecutionAgentAuditObjective(criterionIds),
  });
  const call = activeEvidenceCall(head);
  const auditId = call.callId;
  const ids = [f.executionId];
  const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });
  let attempts = 0;
  let observed = false;
  const tooMany = count > 10;
  const accepted = tooMany ? query.slice(-10) : query;
  f.invoke.mockImplementation(async ({ messages, format }) => {
    const assignment = runtimeCapsule(messages, "runtime_execution_agent_auditor_assignment_v1");
    if (assignment?.phase === "selection") return reply({ auditId, selectedEvidenceIds: ids });
    const lookup = runtimeCapsule(messages, "runtime_auditor_lookup_v1");
    if (lookup) {
      expect(lookup.selection).toEqual({ query: accepted });
      verifyHits(lookup.result as RetainedLookupResult, accepted, crowded);
      observed = true;
      return reply({ auditId, verdict: "pass", criterionIds, gaps: [], neededEvidenceIds: ids,
        notNeededEvidenceIds: [], requestedEvidenceIds: [] });
    }
    expect(JSON.stringify(messages)).not.toContain(fact);
    const decision = { action: "search_result_text", auditId, query };
    if (++attempts === 1) {
      const anthropic = projectAnthropicFormat(format);
      if (anthropic.transport !== "tool") throw new Error("Expected a structured audit tool");
      expect(anthropic.enforcement.strict).toBe(true);
      const projected = projectOpenAIResponsesFormat(format).format;
      if (!projected || projected.type !== "json_schema") throw new Error("Expected a strict JSON schema");
      const ollama = projectOllamaFormat(format).format;
      if (!ollama || ollama === "json") throw new Error("Expected an Ollama schema");
      for (const schema of [anthropic.schema, projected, ollama]) {
        // Provider schemas leave the count to the local parser, even for the oversized request.
        expect(validateJsonSchemaValue(schema, { decision })).toBeUndefined();
        expect(JSON.stringify(schema)).not.toMatch(visibleLimit);
      }
      return reply(decision);
    }
    // Simulate a model narrowing its own request only after an actual parser rejection.
    expect(JSON.stringify(messages)).toContain("execution_result_query_invalid");
    expect(tooMany).toBe(true);
    return reply({ ...decision, query: accepted });
  });
  const context = deriveTestRequestExecutionScope(f.request, {
    runnerConfig: { ...f.request.runnerConfig,
      steps: { ...f.request.runnerConfig.steps, "auditor.decision": { timeoutMs: 20_000 } } },
  });
  const result = await EXECUTION_AGENT_AUDITOR_EXECUTOR.execute({ context, call, ledger: f.ledger, availableChildRoleIds: [] });
  expect(result).toMatchObject({ kind: "terminal", outcome: "completed" });
  expect(observed).toBe(true);
  expect(f.ledger.current()).toBe(head);
  expect(f.invoke).toHaveBeenCalledTimes(tooMany ? 4 : 3);
  expect(attempts).toBe(tooMany ? 2 : 1);
  if (tooMany) expect(search(query)).toEqual({ status: "unavailable" });
  verifyHits(search(accepted), accepted, crowded);
});
