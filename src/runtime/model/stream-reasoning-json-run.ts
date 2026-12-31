import { isRecord } from "../validation/strict-record.js";

const CONSECUTIVE_OBJECTS = 8;
const WRAPPER_WINDOW = 16;
const MIN_REPEATED_SHAPES = 8;

/** Canonicalize field order, preserving array positions and JSON types but no scalar values. */
function shape(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return ["array", value.map(shape)];
  if (typeof value !== "object") return typeof value;
  const fields = value as Record<string, unknown>;
  return ["object", Object.keys(fields).sort().map(key => [key, shape(fields[key])])];
}

function objectWrapperKey(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  return isRecord(value[key]) ? key : undefined;
}

/** Matches complete adjacent objects. A run belongs to a single reasoning attempt. */
export class StreamReasoningJsonRun {
  private previous?: string;
  private consecutive = 0;
  private wrapper?: string;
  private readonly recent: string[] = [];

  reset(): void {
    if (this.previous === undefined) return;
    this.previous = undefined;
    this.consecutive = 0;
    this.wrapper = undefined;
    this.recent.length = 0;
  }

  accept(value: unknown): boolean {
    const current = JSON.stringify(shape(value));
    this.consecutive = current === this.previous ? this.consecutive + 1 : 1;
    this.previous = current;
    if (this.consecutive === CONSECUTIVE_OBJECTS) return true;
    return this.hasRecurringWrappedShapes(objectWrapperKey(value), current);
  }

  private hasRecurringWrappedShapes(key: string | undefined, current: string): boolean {
    if (key !== this.wrapper) this.recent.length = 0;
    this.wrapper = key;
    if (key === undefined) return false;
    if (this.recent.length === WRAPPER_WINDOW) this.recent.shift();
    this.recent.push(current);
    if (this.recent.length < WRAPPER_WINDOW) return false;
    // Count only occurrences after the first of each shape in this window.
    return this.recent.length - new Set(this.recent).size >= MIN_REPEATED_SHAPES;
  }
}
