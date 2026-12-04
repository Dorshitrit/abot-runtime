import { isPlainObject } from "../../structured-output/format-contract.js";

/** How a response departed from "one call of the declared tool with a JSON object". */
export type AnthropicToolOutputDeviation = Readonly<{
  kind: "wrong_tool_name" | "no_tool_call" | "several_tool_calls" | "non_object_input";
  calledTools: readonly string[];
}>;

export type AnthropicToolOutput = Readonly<{
  /** What the model produced as its structured result. The runtime parser accepts or rejects it. */
  text: string;
  deviation?: AnthropicToolOutputDeviation;
}>;

type ToolCall = { index: unknown; name: string; input: string };

const EMPTY_TOOL_INPUT = "{}";

function isJsonObjectText(text: string): boolean {
  try { return isPlainObject(JSON.parse(text)); } catch { return false; }
}

/**
 * Gathers what the model wrote in a response that should carry its result as
 * one call of the declared tool. The provider cannot force that call, so the
 * model may name another tool, write text instead, or call several. None of
 * those is judged here: the collector hands over what was produced, and the
 * runtime parser, which owns acceptance, takes it or asks for a correction.
 */
export class AnthropicToolOutputCollector {
  private readonly calls: ToolCall[] = [];
  private writtenText = "";

  constructor(private readonly declaredToolName: string) {}

  startCall(index: unknown, name: unknown): void {
    this.calls.push({ index, name: typeof name === "string" ? name : "", input: "" });
  }

  appendInput(index: unknown, partialJson: string): void {
    const call = this.calls.find((candidate) => candidate.index === index);
    if (call) call.input += partialJson;
  }

  appendText(text: string): void {
    this.writtenText += text;
  }

  resolve(): AnthropicToolOutput {
    const calledTools = this.calls.map(({ name }) => name);
    // Text beside a tool call is commentary; without any call it is the model's whole answer.
    if (this.calls.length === 0) return { text: this.writtenText, deviation: { kind: "no_tool_call", calledTools } };
    // Several results cannot be one result, and picking one would drop the others silently.
    if (this.calls.length > 1) return { text: "", deviation: { kind: "several_tool_calls", calledTools } };
    const call = this.calls[0]!;
    const text = call.input || EMPTY_TOOL_INPUT;
    if (call.name !== this.declaredToolName) return { text, deviation: { kind: "wrong_tool_name", calledTools } };
    if (!isJsonObjectText(text)) return { text, deviation: { kind: "non_object_input", calledTools } };
    return { text };
  }
}
