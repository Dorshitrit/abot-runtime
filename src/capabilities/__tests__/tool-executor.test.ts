import { describe, expect, test, vi } from "vitest";

import { executeToolCall } from "../tool-executor.js";

describe("tool execution flow", () => {
  test("passes the request-bound model invoker to the implementation", async () => {
    const invokeText = vi.fn();
    const modelInvoker = { invokeText };
    let receivedModelInvoker: unknown;

    await executeToolCall(
      { tool: "model_assisted", params: {} },
      {
        modelInvoker,
        implementations: {
          model_assisted: async (_params, context) => {
            receivedModelInvoker = context?.modelInvoker;
            return {
              ok: true,
              content: "ok",
            };
          },
        },
      },
    );

    expect(receivedModelInvoker).toBe(modelInvoker);
  });

  test.each([true, false])("accepts a minimal plugin result with ok=%s", async (ok) => {
    const executed = await executeToolCall(
      { tool: "web_search", params: { query: "openai" } },
      {
        implementations: {
          web_search: async (params) => ({
            ok,
            content: `result for ${(params.query as string) || ""}`,
          }),
        },
      },
    );

    expect(executed).toEqual({
      ok,
      tool: "web_search",
      content: "result for openai",
    });
  });

  test("discards legacy progress flags and preserves the plugin's data payload", async () => {
    const executed = await executeToolCall(
      { tool: "write_file", params: { path: "memory/a.txt", content: "a" } },
      {
        implementations: {
          write_file: async () => ({
            ok: true,
            content: "write ok",
            progress: true,
            producedNewInformation: true,
            data: { mutationEvidence: true },
          }),
        },
      },
    );

    expect(executed).toEqual({
      ok: true, tool: "write_file", content: "write ok",
      data: { mutationEvidence: true },
    });
  });

  test("passes legacy observation metadata through as ordinary data", async () => {
    const executed = await executeToolCall(
      { tool: "memory_search", params: { query: "name" } },
      {
        implementations: {
          memory_search: async () => ({
            ok: true,
            content: "My name is Test User.",
            data: {
              hasData: true,
              observationMeta: {
                kind: "stable_fact",
                carryPolicy: "always",
              },
            },
          }),
        },
      },
    );

    expect(executed.ok).toBe(true);
    expect(executed.data?.observationMeta).toEqual({
      kind: "stable_fact",
      carryPolicy: "always",
    });
  });

  test("returns explicit fallback for unimplemented tools", async () => {
    const executed = await executeToolCall(
      { tool: "missing_tool", params: {} },
      { implementations: {} },
    );

    expect(executed.ok).toBe(false);
    expect(executed.content).toBe("Tool missing_tool not implemented");
    expect(executed).not.toHaveProperty("progress");
    expect(executed).not.toHaveProperty("producedNewInformation");
    expect(executed.errorCode).toBe("not_implemented");
  });

  test("converts tool errors to deterministic result", async () => {
    const executed = await executeToolCall(
      { tool: "web_search", params: { query: "x" } },
      {
        implementations: {
          web_search: async () => {
            throw new Error("network down");
          },
        },
      },
    );

    expect(executed.ok).toBe(false);
    expect(executed.error).toBe("network down");
    expect(executed.content).toBe("network down");
    expect(executed).not.toHaveProperty("progress");
    expect(executed).not.toHaveProperty("producedNewInformation");
    expect(executed.errorCode).toBe("tool_execution_failed");
  });

  test("reports only bounded outcome metadata when an aborted implementation settles later", async () => {
    const controller = new AbortController();
    let finish!: (value: { ok: boolean; content: string }) => void;
    const implementation = new Promise<{ ok: boolean; content: string }>(
      (resolve) => { finish = resolve; },
    );
    let settlement: Promise<unknown> | undefined;
    const publicResult = executeToolCall({ tool: "write_file", params: {} }, {
      abortSignal: controller.signal,
      implementations: { write_file: async () => implementation },
      onUnderlyingSettlement: (observed) => { settlement = observed; },
    });
    controller.abort();
    expect((await publicResult).errorCode).toBe("request_aborted");
    finish({ ok: true, content: "private file contents" });
    expect(await settlement).toEqual({ status: "fulfilled", ok: true });
  });

  test.each([
    { content: "no status" },
    { ok: true },
    { ok: "true", content: "invalid status" },
  ])("rejects an implementation result with an invalid contract %#", async (invalid) => {
    const executed = await executeToolCall(
      { tool: "invalid_tool", params: {} },
      {
        implementations: {
          invalid_tool: async () => invalid as never,
        },
      },
    );

    expect(executed).toMatchObject({
      ok: false,
      tool: "invalid_tool",
      content: "tool implementations must return ok and content",
      errorCode: "tool_result_invalid",
    });
  });

  test("preserves explicit failed execution results from implementations", async () => {
    const executed = await executeToolCall(
      { tool: "exec", params: { command: "mkdir existing" } },
      {
        implementations: {
          exec: async () => ({
            ok: false,
            content: "Exit code: 1\nSTDOUT:\n(empty)\nSTDERR:\nFile exists",
            progress: true,
            producedNewInformation: true,
            actions: [{ type: "unknown", details: "mkdir existing" }],
            exitCode: 1,
            stdout: "(empty)",
            stderr: "File exists",
            error: "File exists",
            errorCode: "non_zero_exit",
          }),
        },
      },
    );

    expect(executed).not.toHaveProperty("progress");
    expect(executed).not.toHaveProperty("producedNewInformation");
    expect(executed).toMatchObject({
      ok: false,
      tool: "exec",
      actions: [{ type: "unknown", details: "mkdir existing" }],
      exitCode: 1,
      stdout: "(empty)",
      stderr: "File exists",
      error: "File exists",
      errorCode: "non_zero_exit",
    });
  });

  test("logs bounded action metadata without action targets or details", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const sensitiveTarget =
      "/private/runtime/agent-work/request-123/artifact.txt";
    const sensitiveDetails = "private implementation detail";

    await executeToolCall(
      { tool: "write_file", params: {} },
      {
        implementations: {
          write_file: async () => ({
            ok: true,
            content: "write ok",
            actions: [
              {
                type: "establish_target",
                target: sensitiveTarget,
                details: sensitiveDetails,
              },
            ],
          }),
        },
      },
    );

    const resultLog = log.mock.calls
      .map(([entry]) => String(entry))
      .find((entry) => entry.includes('"event":"tool.execution.result"'));
    expect(resultLog).toBeDefined();
    expect(JSON.parse(resultLog!)).toMatchObject({
      tool: "write_file",
      ok: true,
      actionCount: 1,
      actionTypes: ["establish_target"],
    });
    expect(resultLog).not.toContain(sensitiveTarget);
    expect(resultLog).not.toContain(sensitiveDetails);
  });
});
