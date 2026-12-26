import { expect, it, vi } from "vitest";
import { MAX_SESSION_REFERENCES, sessionReferenceFields } from "../../shared/session-references.js";
import { createSessionReplyReferences } from "../capabilities/session-history/inline-references.js";

const source = { sessionId: "past", messageId: "3", createdAt: 1700000000000 };
const target = { ...source, title: "טיול ביוון" };
const signal = new AbortController().signal;

it("keeps prose, ordinary links, literal examples and images intact while resolving selected targets once", async () => {
  const resolve = vi.fn(async (token: string) => token === "issued" ? target : undefined);
  const refs = createSessionReplyReferences(resolve, () => true);
  const literal = [
    "🌅 [site](https://example.com)", "`[example](chat:issued)`", "![image](chat:issued)",
    "```md\n[test](chat:issued)\n```", "~~~\n[test](chat:issued)\n~~~", "",
  ].join("\n");
  const result = await refs.project(literal + "[שם](chat:issued) / [ישן](chat:gone) / [מקור](chat:issued)", signal);
  expect(result.output).toBe(literal + target.title + " / ישן / " + target.title);
  expect(resolve.mock.calls.map(([token]) => token)).toEqual(["issued", "gone"]);
  const start = literal.length;
  const end = start + target.title.length;
  expect(result.sessionReferences).toEqual([
    { ...source, start, end },
    { ...source, start: end + 9, end: end + 9 + target.title.length },
  ]);
});

it("keeps inactive responses untouched and bounds lookups, links and cancellation", async () => {
  const resolve = vi.fn(async () => target);
  const inactive = createSessionReplyReferences(resolve, () => false);
  const text = "[example](chat:illustration)";
  expect(inactive.guidance()).toBeUndefined();
  expect(await inactive.project(text, signal)).toEqual({ output: text });
  expect(resolve).not.toHaveBeenCalled();
  const active = createSessionReplyReferences(resolve, () => true);
  await expect(active.project(text, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  const many = Array.from({ length: MAX_SESSION_REFERENCES + 1 }, (_, i) => "[fallback](chat:r" + i + ")");
  const result = await active.project(many.join(", "), signal);
  expect(resolve).toHaveBeenCalledTimes(MAX_SESSION_REFERENCES);
  expect(result.sessionReferences).toHaveLength(MAX_SESSION_REFERENCES);
  expect(result.output.endsWith(", fallback")).toBe(true);
});

it("drops malformed, overlapping or out-of-range stored targets and strips unknown metadata", () => {
  const link = { ...source, start: 1, end: 3 };
  expect(sessionReferenceFields("abcd", [{ ...link, hidden: "private" }])).toEqual({ sessionReferences: [link] });
  for (const value of [[link, link], [{ ...link, end: 5 }], [{ ...link, sessionId: "../private" }],
    [{ ...link, messageId: "" }], [{ ...link, requestId: 1 }], [{ ...link, createdAt: -1 }], [null]]) {
    expect(sessionReferenceFields("abcd", value)).toEqual({});
  }
});
