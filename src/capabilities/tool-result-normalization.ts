import { hasValidResultContent } from "./result-content.js";
import { isToolResultMedia } from "./tool-media.js";
import { hasValidToolContextText } from "./tool-context-text.js";
import type {
  ToolImplementationOutput,
  ToolExecutionResult,
} from "./tool-types.js";

export function normalizeImplementationOutput(
  value: ToolImplementationOutput,
): ToolImplementationOutput & { progress: boolean } {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof value.ok !== "boolean" ||
    !hasValidResultContent(value) ||
    typeof value.producedNewInformation !== "boolean" ||
    !isToolResultMedia(value.media) ||
    !hasValidToolContextText(value)
  ) {
    const error = new TypeError(
      "tool implementations must return ok, content, and producedNewInformation",
    ) as TypeError & { code: string };
    error.code = "tool_result_invalid";
    throw error;
  }
  const hasFailedInterruption = !value.ok && value.interruption === "aborted";
  return {
    ...(value.contextTextFields
      ? { contextTextFields: Object.freeze([...value.contextTextFields]) }
      : {}),
    ...(hasFailedInterruption ? { interruption: value.interruption } : {}),
    ...(value.media ? { media: value.media } : {}),
    ok: value.ok,
    content: value.content,
    ...(value.summary !== undefined && value.summary !== value.content ? { summary: value.summary } : {}),
    ...(value.change ? { change: value.change.summary === value.change.content
      ? { content: value.change.content } : value.change } : {}),
    progress: value.ok && value.progress === true,
    producedNewInformation: value.ok && value.producedNewInformation,
    ...(Array.isArray(value.actions) ? { actions: value.actions } : {}),
    ...(typeof value.exitCode === "number" ? { exitCode: value.exitCode } : {}),
    ...(typeof value.stdout === "string" ? { stdout: value.stdout } : {}),
    ...(typeof value.stderr === "string" ? { stderr: value.stderr } : {}),
    ...(value.data ? { data: value.data } : {}),
    ...(typeof value.error === "string" && value.error ? { error: value.error } : {}),
    ...(typeof value.errorCode === "string" && value.errorCode ? { errorCode: value.errorCode } : {}),
  };
}

export function projectToolExecutionResult(
  tool: string,
  result: ToolImplementationOutput,
): ToolExecutionResult {
  return { ...normalizeImplementationOutput(result), tool };
}
