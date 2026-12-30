const OUTPUT_PREVIEW_CHARACTERS = 4_000;

export type AutomationOutputPart = Readonly<{
  value: string;
  truncated: boolean;
  totalCharacters: number;
}>;

export type AutomationSavedOutput = Readonly<{
  text?: AutomationOutputPart;
  data?: AutomationOutputPart;
  full: boolean;
}>;

export type AutomationSavedOutcome = Readonly<{
  kind: "rejected" | "uncertain";
  errorCode?: string;
}>;

function projectPart(value: string, full: boolean): AutomationOutputPart {
  return {
    value: full ? value : value.slice(0, OUTPUT_PREVIEW_CHARACTERS),
    truncated: !full && value.length > OUTPUT_PREVIEW_CHARACTERS,
    totalCharacters: value.length,
  };
}

function projectReportData(data: unknown, streams: unknown): unknown {
  if (streams === undefined) return data;
  if (streams === null) return { data, outputOmitted: "Command output exceeded the saved artifact budget." };
  if (typeof streams !== "object" || Array.isArray(streams)) throw new Error("automation_result_invalid");
  const { stdout, stderr } = streams as { stdout?: unknown; stderr?: unknown };
  if (stdout !== undefined && typeof stdout !== "string") throw new Error("automation_result_invalid");
  if (stderr !== undefined && typeof stderr !== "string") throw new Error("automation_result_invalid");
  if (canIncludeStreamsInMetadata(data)) return { ...data, stdout, stderr };
  return { data, stdout, stderr };
}

function canIncludeStreamsInMetadata(data: unknown): data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  return !("stdout" in data || "stderr" in data);
}

/** Direct-tool rejections and uncertain results intentionally have no output text. */
export function projectAutomationSavedOutput(value: unknown, full: boolean): AutomationSavedOutput | null {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("automation_result_invalid");
  const saved = value as { text?: unknown; data?: unknown; streams?: unknown };
  if (saved.text === undefined && saved.data === undefined) return null;
  if (saved.text !== undefined && typeof saved.text !== "string")
    throw new Error("automation_result_invalid");
  const data = projectReportData(saved.data, saved.streams);
  let structured: string | undefined;
  if (data !== undefined) {
    try { structured = JSON.stringify(data, null, 2); } catch {
      throw new Error("automation_result_invalid");
    }
    if (typeof structured !== "string") throw new Error("automation_result_invalid");
  }
  return {
    ...(typeof saved.text === "string" ? { text: projectPart(saved.text, full) } : {}),
    ...(structured !== undefined ? { data: projectPart(structured, full) } : {}),
    full,
  };
}

export function projectAutomationSavedOutcome(value: unknown): AutomationSavedOutcome | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const saved = value as { kind?: unknown; code?: unknown };
  if (saved.kind !== "rejected" && saved.kind !== "uncertain") return undefined;
  return { kind: saved.kind,
    ...(typeof saved.code === "string" ? { errorCode: saved.code } : {}) };
}
