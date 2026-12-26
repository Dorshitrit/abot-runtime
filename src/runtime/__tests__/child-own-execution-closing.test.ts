import { describe, expect, it } from "vitest";
import { projectChildOwnExecutionClosing } from "../context/child-own-execution-closing.js";

const ownExecution = {
  authority: "runtime_observed",
  settledExecutionCount: 0,
  succeededExecutionCount: 0,
};

function report(extra: Record<string, unknown>): string {
  return JSON.stringify({ kind: "runtime_worker_execution_report_v1", callId: "call-2", ...extra });
}

describe("child own execution closing", () => {
  it("is the last field of a result message it is spread into", () => {
    const closing = projectChildOwnExecutionClosing({ roleId: "worker", summary: report({ ownExecution }) });
    const message = { kind: "runtime_child_result", summary: "s", workReceipt: {}, ...closing };

    expect(closing).toEqual({ childOwnExecution: ownExecution });
    expect(Object.keys(message).at(-1)).toBe("childOwnExecution");
  });

  it("projects nothing for a report stored before the fact existed", () => {
    expect(projectChildOwnExecutionClosing({ roleId: "worker", summary: report({}) })).toEqual({});
  });

  it("projects only supported facts from an older report without rewriting it", () => {
    const current = { ...ownExecution, presenceEffect: "Only this worker's own executions." };
    const original = report({ ownExecution: { ...current, succeededMutationCount: 0 } });
    const child = { roleId: "worker", summary: original };
    expect(projectChildOwnExecutionClosing(child)).toEqual({ childOwnExecution: current });
    expect(child.summary).toBe(original);
  });

  it("projects nothing from authored text or from another role", () => {
    const summary = report({ ownExecution });

    expect(projectChildOwnExecutionClosing({ roleId: "planner", summary })).toEqual({});
    expect(projectChildOwnExecutionClosing({ roleId: "worker", summary: "The file was updated." })).toEqual({});
    expect(
      projectChildOwnExecutionClosing({
        roleId: "worker",
        summary: report({ ownExecution: { ...ownExecution, authority: "accepted_model_judgment" } }),
      }),
    ).toEqual({});
  });
});
