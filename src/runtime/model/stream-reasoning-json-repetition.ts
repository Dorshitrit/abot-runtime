import { StreamReasoningJsonRun } from "./stream-reasoning-json-run.js";

const MAX_OBJECT_CHARS = 16_384;
const MAX_DEPTH = 64;

/** One reasoning attempt. Only a literal }{ can continue a run across objects. */
export class StreamReasoningJsonRepetition {
  private candidate = "";
  private depth = 0;
  private awaitingKey = false;
  private quoted = false;
  private escaped = false;
  private readonly run = new StreamReasoningJsonRun();

  accept(char: string): boolean {
    // A brace in prose must not swallow the next real object.
    if (this.awaitingKey && !/[ \t\r\n]/.test(char)) {
      this.awaitingKey = false;
      if (char !== '"' && char !== "}") this.discard();
    }
    if (!this.depth && !this.quoted) {
      if (char !== "{") {
        this.run.reset();
        this.quoted = char === '"';
        return false;
      }
      this.awaitingKey = true;
      this.candidate = "{";
      this.depth = 1;
      return false;
    }

    if (this.candidate) this.candidate += char;
    if (this.quoted) {
      if (char < " ") {
        this.discard();
        return false;
      }
      if (!this.escaped && char === '"') this.quoted = false;
      this.escaped = !this.escaped && char === "\\";
    } else if (char === '"') {
      this.quoted = true;
    } else if (char === "{" || char === "[") {
      this.depth++;
    } else if (char === "}" || char === "]") {
      this.depth--;
    }

    // Keep tracking delimiters through rejected objects without retaining their contents.
    if (this.depth > MAX_DEPTH || this.candidate.length > MAX_OBJECT_CHARS) {
      this.candidate = "";
      this.run.reset();
    }
    if (this.depth || !this.candidate) return false;
    return this.completeObject();
  }

  private discard(): void {
    this.candidate = "";
    this.depth = 0;
    this.quoted = false;
    this.escaped = false;
    this.run.reset();
  }

  private completeObject(): boolean {
    const raw = this.candidate;
    this.candidate = "";
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      this.run.reset();
      return false;
    }
    return this.run.accept(value);
  }
}
