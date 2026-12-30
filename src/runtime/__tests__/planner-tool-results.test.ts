import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { REQUEST_TOOL_RESULTS_MESSAGE_KIND, type RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { buildSupervisorDecisionInput } from "../steps/supervisor-decision/input.js";
import { createProcedureOrchestrationFixture } from "./support/supervisor-procedure-orchestration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

function result(
  executionId: string,
  outcome: "succeeded" | "failed",
  ...targets: string[]
): RequestToolResult {
  return Object.freeze({
    executionId,
    callId: `call-${executionId}`,
    invocationAttempt: 1,
    capabilityId: "test.capability",
    declaredEffect: "mutation",
    outcome,
    summary: `${executionId}:${outcome}`,
    ...(targets.length > 0
      ? {
          references: Object.freeze(
            targets.map((target) =>
              Object.freeze({ kind: "tool_target" as const, target }),
            ),
          ),
        }
      : {}),
  });
}

function supervisorResults(results: readonly RequestToolResult[]) {
  const { request } = createProcedureOrchestrationFixture(() => ({ requiresProcedure: true }));
  const input = buildSupervisorDecisionInput(request, {
    allowedRoleIds: ["worker"], remainingRoleCalls: 2, toolResults: { sourceRevision: 12, results },
  });
  const message = input.context.messages.find(row =>
    row.role === "user" && row.content.includes(REQUEST_TOOL_RESULTS_MESSAGE_KIND),
  );
  expect(message).toBeDefined();
  return JSON.parse(message!.content).results;
}

describe("Supervisor tool results during planning", () => {
  test.each([true, false])("preserves parallel peers and later attempts, read first=%s", readFirst => {
    const write = result("write", "succeeded", "document");
    const read = {
      ...result("read", "succeeded", "document"), callId: write.callId,
      declaredEffect: "observation",
    } as const;
    const rows = readFirst ? [read, write] : [write, read];
    const later = { ...write, executionId: "later", invocationAttempt: 2 };
    expect(supervisorResults(rows)).toEqual(rows);
    expect(supervisorResults([...rows, later])).toEqual([...rows, later]);
  });

  test.each([true, false])("retains distinct outcomes on one target, failure first=%s", failedFirst => {
    const failed = result("failed", "failed", "project/events.json");
    const successful = result("succeeded", "succeeded", "project/events.json");
    const rows = failedFirst ? [failed, successful] : [successful, failed];
    expect(supervisorResults(rows)).toEqual(rows);
  });

  test("preserves multi-target and untargeted results when all targets recur", () => {
    const rows = [
      result("multi-target", "succeeded", "project/index.html", "project/style.css"),
      result("newer-css", "failed", "project/style.css"),
      result("untargeted-observation", "succeeded"),
      result("successful-html", "succeeded", "project/index.html"),
    ];
    expect(supervisorResults(rows)).toEqual(rows);
  });
});
