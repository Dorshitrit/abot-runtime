/** Stable result codes also present in stored observations. Only the SDK
 * translates detailed reasons to lifecycle states. No status implies success. */
const processStates = {
  queued: "queued",
  running: "running",
  completed: "completed",
  cancelled: "cancelled",
  aborted: "aborted",
  hard_timeout: "timeout",
  idle_timeout: "timeout",
  output_storage_failed: "error",
  sandbox_failed: "error",
  stdin_failed: "error",
  spawn_failed: "error",
} as const;

type ProcessCode = keyof typeof processStates;

/** Counts describe one observation in JS string units, excluding preview markers. */
export type ToolProcessStreamBounds = Readonly<{
  truncated: boolean;
  originalChars: number;
  returnedChars: number;
  omittedChars: number;
}>;

/** Optional fields in ToolImplementationOutput.data, alongside plugin-owned data.
 * Both streams must be present on the result, even when empty. */
export type ToolProcessOutputData = Readonly<{
  processStatus: ProcessCode;
  outputBounds: Readonly<{
    stdout: ToolProcessStreamBounds;
    stderr: ToolProcessStreamBounds;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}>;

type StreamObservation = Readonly<{ characters: number; truncated: boolean }>;

export type ToolProcessObservation = Readonly<{
  status: (typeof processStates)[ProcessCode];
  reason?: ProcessCode;
  stdout: StreamObservation;
  stderr: StreamObservation;
}>;

function isProcessCode(value: unknown): value is ProcessCode {
  return typeof value === "string" && Object.hasOwn(processStates, value);
}

function isBoundsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStreamObservation(text: string | undefined, bounds: unknown): StreamObservation | undefined {
  if (typeof text !== "string" || !isBoundsRecord(bounds)) return;
  const { originalChars, returnedChars, omittedChars, truncated } = bounds;
  if (returnedChars !== text.length || typeof originalChars !== "number") return;
  if (!Number.isSafeInteger(originalChars) || originalChars < text.length) return;
  if (omittedChars !== originalChars - text.length || truncated !== (omittedChars > 0)) return;
  return { characters: text.length, truncated };
}

/** A missing or inconsistent observation leaves coverage unknown. Never
 * rewrite the result, whose exact serialized form may already be stored. */
export function readToolProcessOutput(result: Readonly<{
  data?: Readonly<Record<string, unknown>>;
  stdout?: string;
  stderr?: string;
}>): ToolProcessObservation | undefined {
  const code = result.data?.processStatus;
  if (!isProcessCode(code)) return;
  const bounds = result.data?.outputBounds;
  if (!isBoundsRecord(bounds)) return;
  const stdout = readStreamObservation(result.stdout, bounds.stdout);
  const stderr = readStreamObservation(result.stderr, bounds.stderr);
  if (!stdout || !stderr) return;
  const status = processStates[code];
  return { status, ...(status === code ? {} : { reason: code }), stdout, stderr };
}
