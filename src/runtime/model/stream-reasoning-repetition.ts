import { StreamReasoningJsonRepetition } from "./stream-reasoning-json-repetition.js";

const WORDS_PER_SEQUENCE = 5;
const WINDOW_SIZE = 100;
const WINDOWS = 5;
const MIN_REPEATS = 40;
const HISTORY_SIZE = WINDOWS * WINDOW_SIZE;
const MAX_WORD_LENGTH = 256;
const MAX_HISTORY_CHARS = 1_000_000;

/** Keep exact keys in two bounded generations. Eviction can only miss repeats. */
class SeenSequences {
  private previous = new Set<string>();
  private current = new Set<string>();
  private chars = 0;

  observe(sequence: string): boolean {
    if (this.current.has(sequence)) return true;
    const repeated = this.previous.has(sequence);
    if (this.chars >= MAX_HISTORY_CHARS) {
      this.previous = this.current;
      this.current = new Set();
      this.chars = 0;
    }
    this.current.add(sequence);
    this.chars += sequence.length;
    return repeated;
  }
}

/** One attempt, before assistant output. Only a word boundary completes a sequence. */
export class StreamReasoningRepetition {
  private readonly objects = new StreamReasoningJsonRepetition();
  private readonly seen = new SeenSequences();
  private readonly words: string[] = [];
  private readonly prefix = new Uint32Array(HISTORY_SIZE + 1);
  private word = "";
  private highSurrogate = "";
  private wordCount = 0;
  private repeats = 0;

  constructor(private readonly onProgress?: () => void) {}

  /** Returns the first triggering word position, independent of transport chunking. */
  accept(delta: string): number | undefined {
    const previousCount = this.wordCount;
    const text = this.highSurrogate + delta;
    this.highSurrogate = /[\uD800-\uDBFF]$/.test(text) ? text.slice(-1) : "";
    for (const char of text.slice(0, text.length - this.highSurrogate.length)) {
      if (/[\p{L}\p{N}_]/u.test(char)) {
        if (this.word.length <= MAX_WORD_LENGTH) this.word += char;
      } else if (this.word && this.completeWord()) {
        return this.wordCount;
      }
      if (this.objects.accept(char)) return this.wordCount;
    }
    if (this.wordCount > previousCount) this.onProgress?.();
    return undefined;
  }

  private completeWord(): boolean {
    this.wordCount++;
    // Never equate two different long identifiers on a truncated prefix.
    this.words.push(this.word.length > MAX_WORD_LENGTH ? "" : this.word.toLowerCase());
    this.word = "";
    if (this.words.length < WORDS_PER_SEQUENCE) return false;
    const repeated = !this.words.includes("") && this.seen.observe(this.words.join(" "));
    this.words.shift();
    if (repeated) this.repeats++;
    const count = this.wordCount - WORDS_PER_SEQUENCE + 1;
    this.prefix[count % this.prefix.length] = this.repeats;
    return count >= HISTORY_SIZE && this.allWindowsRepetitive(count);
  }

  /** Sliding prefix counts let all five adjacent windows move by one word at a time. */
  private allWindowsRepetitive(end: number): boolean {
    let after = this.repeats;
    for (let i = 0; i < WINDOWS; i++) {
      end -= WINDOW_SIZE;
      const before = this.prefix[end % this.prefix.length];
      if (after - before < MIN_REPEATS) return false;
      after = before;
    }
    return true;
  }
}
