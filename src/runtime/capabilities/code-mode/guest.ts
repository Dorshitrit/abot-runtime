import type { Readable } from "node:stream";
import { identifier } from "../../../capabilities/normal-invocation/contract-fields.js";
import type { PluginCommandSandbox } from "../../../plugin-contract/command-sandbox.js";
import { WORKER_CAPABILITY_COUNT_MAX } from "../../orchestration/worker-capabilities/contracts.js";
import { codeModeGuestProgram } from "./guest-program.js";

export type CodeModeScriptRequest = Readonly<{
  script: string;
  operations: readonly string[];
  sandbox: PluginCommandSandbox;
  signal: AbortSignal;
  invoke(operation: string, controls: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>;
}>;

const maxCalls = 8;
const maxPacketBytes = 80 * 1024;
const maxReplyBytes = 32 * 1024;
const timeoutMs = 90_000;
// The argument containing Python source is fixed. The second argument can
// contain only the base64 alphabet, including when the script contains quotes.
const pythonCommand = "/usr/bin/python3 -I -S -B -c '" + codeModeGuestProgram.replaceAll("'", "'\\''") + "' ";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCanonicalInvocationId(name: string): boolean {
  try {
    return identifier("code_mode", "identifier", name) === name;
  } catch {
    return false;
  }
}

function boundedJson(data: unknown): string {
  if (data === undefined) throw new Error("code_mode_non_json_result");
  let entries = 0;
  let contentBytes = 0;
  function boundedValue(key: string, value: unknown): unknown {
    entries++;
    contentBytes += Buffer.byteLength(key);
    if (typeof value === "string") contentBytes += Buffer.byteLength(value);
    if (entries > 16_384 || contentBytes > maxPacketBytes) throw new Error("code_mode_input_too_large");
    // Match the plugin result's JSON wire semantics for optional fields.
    if (value === undefined) return undefined;
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("code_mode_non_json_result");
    if (value !== null && !["object", "string", "number", "boolean"].includes(typeof value))
      throw new Error("code_mode_non_json_result");
    return value;
  }
  let json: string;
  try {
    json = JSON.stringify(data, boundedValue);
  } catch (error) {
    if (error instanceof Error && error.message === "code_mode_input_too_large") throw error;
    throw new Error("code_mode_non_json_result");
  }
  if (Buffer.byteLength(json) > maxPacketBytes) throw new Error("code_mode_input_too_large");
  return json;
}

async function boundedOutput(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > limit) throw new Error("code_mode_guest_output_limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

async function readGuestFrame(sandbox: PluginCommandSandbox, payload: string, signal: AbortSignal) {
  signal.throwIfAborted();
  // No paths resolver or project/session identity. This interpreter has no file-writing statements.
  const child = await sandbox.start({command: pythonCommand + payload, cwd: ".", timeoutMs, signal}).catch(() => {
    signal.throwIfAborted();
    throw new Error("code_mode_sandbox_unavailable");
  });
  const abortGuest = () => child.cancel();
  signal.addEventListener("abort", abortGuest, {once: true});
  try {
    signal.throwIfAborted();
    const [stdout, stderr, receipt] = await Promise.all([
      boundedOutput(child.stdout, maxReplyBytes), boundedOutput(child.stderr, 4096), child.completion,
    ]);
    signal.throwIfAborted();
    if (receipt.exitCode === 127) throw new Error("code_mode_guest_python_unavailable");
    if (receipt.exitCode !== 0 || receipt.timedOut || receipt.appliedFiles || receipt.changeSetId ||
        receipt.workspace?.includedFiles || receipt.workspace?.excludedOutputs || stderr.length)
      throw new Error("code_mode_guest_execution_failed");
    const frame: unknown = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(stdout));
    if (!isRecord(frame)) throw new Error("code_mode_guest_invalid_frame");
    return frame;
  } catch (error) {
    child.cancel();
    signal.throwIfAborted();
    if (error instanceof Error && /^code_mode_[a-z_]{1,48}$/u.test(error.message)) throw error;
    throw new Error("code_mode_guest_execution_failed");
  } finally {
    signal.removeEventListener("abort", abortGuest);
  }
}

async function runSteps(input: CodeModeScriptRequest, signal: AbortSignal): Promise<unknown> {
  const script = input.script;
  if (typeof script !== "string" || Buffer.byteLength(script) > 8192)
    throw new Error("code_mode_script_limit");
  const operations = [...new Set(input.operations)];
  if (operations.length > WORKER_CAPABILITY_COUNT_MAX || !operations.every(isCanonicalInvocationId))
    throw new Error("code_mode_operation_names_invalid");
  const results: unknown[] = [];
  while (results.length <= maxCalls) {
    signal.throwIfAborted();
    const packet = boundedJson({script, operations, results, callLimit: maxCalls, replyLimit: maxReplyBytes});
    const payload = Buffer.from(packet).toString("base64");
    const frame = await readGuestFrame(input.sandbox, payload, signal);
    if (frame.kind === "error") {
      const reason = typeof frame.reason === "string" && /^[a-z_]{1,40}$/u.test(frame.reason) ? frame.reason : "invalid_script";
      throw new Error("code_mode_" + reason);
    }
    if (frame.index !== results.length) throw new Error("code_mode_guest_invalid_frame");
    if (frame.kind === "return" && results.length > 0 && Object.hasOwn(frame, "value")) return frame.value;
    if (frame.kind !== "call" || results.length >= maxCalls || typeof frame.operation !== "string" ||
        !operations.includes(frame.operation) || !isRecord(frame.controls) ||
        !Object.keys(frame.controls).every(isCanonicalInvocationId))
      throw new Error("code_mode_guest_invalid_call");
    signal.throwIfAborted();
    const result = await input.invoke(frame.operation, frame.controls, signal).catch((error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof Error && /^code_mode_[a-z_]{1,48}$/u.test(error.message)) throw error;
      throw new Error("code_mode_operation_failed");
    });
    signal.throwIfAborted();
    results.push(JSON.parse(boundedJson(result)));
  }
  throw new Error("code_mode_call_limit");
}

/** Every guest starts from the same source and completed results. Earlier calls
 * read their locally captured values and can never be dispatched again. */
export async function runCodeModeScript(input: CodeModeScriptRequest): Promise<unknown> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)]);
  signal.throwIfAborted();
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, {once: true});
  });
  try {
    return await Promise.race([runSteps(input, signal), stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
