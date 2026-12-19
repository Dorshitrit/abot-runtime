import { isDeepStrictEqual } from "node:util";

/** A step opts in for one array of objects. The step owns the meaning of a bound target. */
export type StreamRepetitionPolicy = Readonly<{
  arrayPath: readonly string[];
  hasBoundTarget(item: Readonly<Record<string, unknown>>): boolean;
}>;

const CONSECUTIVE_IDENTICAL_ITEMS = 8;

/** Observe complete array members only. The normal decoder still owns validation of the response. */
export class StreamArrayRepetition {
  private readonly parents: string[] = [];
  private key = "";
  private quoted = false;
  private escaped = false;
  private inArray = false;
  private finished = false;
  private item = "";
  private previous?: Record<string, unknown>;
  private consecutive = 0;

  constructor(
    private readonly policy: StreamRepetitionPolicy,
    private readonly onRepeat: (count: number, bound: boolean) => void,
  ) {}

  accept(delta: string): void {
    for (const char of delta) {
      if (this.finished) return;
      if (this.inArray && !this.item && char !== "{") {
        if (char === "," || /\s/.test(char)) continue;
        // The array ended, or it does not contain the objects the step declared.
        this.finished = true;
        return;
      }
      if (this.inArray) this.item += char;
      if (this.quoted) {
        this.readString(char);
        continue;
      }
      if (char === '"') {
        this.quoted = true;
        this.key = "";
      } else if (char === "{" || char === "[") {
        this.open(char);
      } else if (char === "}" || char === "]") {
        this.parents.pop();
        if (this.inArray && this.parents.length === this.policy.arrayPath.length + 1) this.completeItem();
      }
    }
  }

  private readString(char: string): void {
    if (!this.escaped && char === '"') {
      this.quoted = false;
      return;
    }
    if (!this.inArray) this.key += char;
    this.escaped = !this.escaped && char === "\\";
  }

  private atDeclaredArray(): boolean {
    const path = this.policy.arrayPath;
    return this.parents.length === path.length && this.key === path.at(-1) &&
      this.parents.slice(1).every((key, i) => key === path[i]);
  }

  private open(char: string): void {
    if (!this.inArray && char === "[" && this.atDeclaredArray()) this.inArray = true;
    this.parents.push(char === "{" ? this.key : "");
    this.key = "";
  }

  private completeItem(): void {
    let current: Record<string, unknown>;
    try {
      current = JSON.parse(this.item);
    } catch {
      this.finished = true;
      return;
    }
    this.item = "";
    this.consecutive = isDeepStrictEqual(current, this.previous) ? this.consecutive + 1 : 1;
    this.previous = current;
    if (this.consecutive !== CONSECUTIVE_IDENTICAL_ITEMS) return;
    const bound = this.policy.hasBoundTarget(current);
    this.onRepeat(this.consecutive, bound);
    this.finished = bound;
  }
}
