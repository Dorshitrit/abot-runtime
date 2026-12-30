import { quoteUntrusted } from "../untrusted-text.js";

export type QuotedWindow = Readonly<{ text: string; truncated: boolean }>;

/** Size the encoded payload before framing. Never cut an escape or a surrogate pair. */
export function quotedWindow(value: string, maxChars: number): QuotedWindow {
  let end = Math.min(value.length, maxChars);
  const fits = (length: number) =>
    quoteUntrusted(value.slice(0, length)).length <= maxChars + 2;
  if (!fits(end)) {
    let start = 0;
    while (start + 1 < end) {
      const middle = Math.floor((start + end) / 2);
      if (fits(middle)) start = middle;
      else end = middle;
    }
    end = start;
  }
  if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1] ?? ""))
    end -= 1;
  return { text: value.slice(0, end), truncated: end < value.length };
}
