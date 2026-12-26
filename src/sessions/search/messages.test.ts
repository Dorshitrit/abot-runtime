import { expect, test } from "vitest";
import type { SessionMessage, SessionRecord } from "../types.js";
import { findMatchingMessage, readMessagePage, resolveMessageCitation } from "./messages.js";

const createdAt = "2026-01-01T00:00:00.000Z";
function session(...contents: (string | Partial<SessionMessage>)[]): SessionRecord {
  return {
    id: "history", title: "hidden", createdAt, updatedAt: createdAt, lastAgentMode: "reasoning",
    messageCount: contents.length,
    messages: contents.map((item, i) => ({
      id: "msg-" + i, createdAt, role: "user", content: "hidden",
      ...(typeof item === "string" ? { content: item } : item),
    })),
  };
}

test("matches literal multilingual text and prefers the latest user's own words over assistant echoes", () => {
  const query = "שלום Å.*[xyz] (1)\\test?";
  const latest = "🍕".repeat(100) + query + "🍕".repeat(100);
  const record = session(query, latest, { role: "assistant", content: "echo " + query });
  const match = findMatchingMessage(record, query.toLowerCase())!;
  expect(match).toMatchObject({ role: "user", createdAt, anchor: { id: "msg-1", offset: 200 } });
  expect(match.snippet.length).toBeLessThanOrEqual(160);
  expect(match.snippet).toContain(query);
  expect(match.snippet).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(findMatchingMessage(record, "^.*$")).toBeUndefined();
  expect(findMatchingMessage(record, " ")).toBeUndefined();
});

test("returns only conversation text, including ordinary terminal replies and excluding replies to scheduled prompts", () => {
  const record = session(
    { content: "hello", observationContent: "hidden", requestId: "hidden" },
    { role: "assistant", kind: "tool_approval_request" },
    { role: "assistant", grounding: "tool_observation" },
    { role: "assistant", source: "agent_bridge" },
    { role: "assistant", source: "co_worker" },
    { source: "cron", requestId: "scheduled" },
    { role: "assistant", kind: "terminal", source: "request", requestId: "scheduled" },
    { role: "assistant", kind: "terminal", source: "request", content: "answer", requestId: "hidden" },
  );
  record.messages = record.messages.filter(message => message.source !== "cron");
  expect(findMatchingMessage(record, "hidden")).toBeUndefined();
  const match = findMatchingMessage(record, "answer")!;
  expect(match.role).toBe("assistant");
  expect(readMessagePage(record, match.anchor)).toEqual({ messages: [
    { role: "user", text: "hello", createdAt },
    { role: "assistant", text: "answer", createdAt },
  ] });
});

test("centers the first page on the hit and continues chronologically on either side", () => {
  const record = session(...Array.from({ length: 14 }, (_, i) => "msg-" + i));
  const match = findMatchingMessage(record, "msg-7")!;
  const middle = readMessagePage(record, match.anchor)!;
  const older = readMessagePage(record, middle.older!)!;
  const newer = readMessagePage(record, middle.newer!)!;
  expect(middle.messages.map(m => m.text)).toEqual(["msg-5", "msg-6", "msg-7", "msg-8", "msg-9"]);
  expect(older.older).toBeUndefined();
  expect(newer.newer).toBeUndefined();
  expect([...older.messages, ...middle.messages, ...newer.messages].map(m => m.text))
    .toEqual(record.messages.map(m => m.content));
  expect(readMessagePage(record, older.newer!)).toEqual(middle);
  expect(readMessagePage(record, newer.older!)).toEqual(middle);
});

test("ignores malformed records and does not project arbitrary date metadata into a page", () => {
  const record = session("visible", { createdAt: "x".repeat(5_000) });
  const { anchor } = findMatchingMessage(record, "visible")!;
  expect(findMatchingMessage(record, "hidden")).toBeUndefined();
  expect(readMessagePage(record, anchor)?.messages).toHaveLength(1);
  record.messages.push(null as unknown as SessionMessage);
  expect(readMessagePage(record, anchor)).toBeUndefined();
  expect(findMatchingMessage(record, "visible")).toBeUndefined();
});

test("continues inside long messages without gaps, repeats, or broken surrogate pairs", () => {
  const content = "x🍕".repeat(2_000) + "found" + "🙂y".repeat(2_500);
  const record = session("start", content, "end");
  const match = findMatchingMessage(record, "found")!;
  const first = readMessagePage(record, match.anchor)!;
  expect(first.messages).toEqual([{ role: "user", createdAt, truncated: true, text: expect.stringContaining("found") }]);
  const pages = [first];
  for (const side of ["older", "newer"] as const) {
    let cursor = first[side];
    while (cursor) {
      const page = readMessagePage(record, cursor)!;
      if (side === "older") pages.unshift(page);
      else pages.push(page);
      expect(pages.length).toBeLessThan(15);
      cursor = page[side];
    }
  }
  for (const page of pages) {
    const texts = page.messages.map(m => m.text);
    expect(texts.join("").length).toBeLessThanOrEqual(2_000);
    for (const text of texts) expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
  }
  expect(pages.flatMap(p => p.messages.map(m => m.text)).join("")).toBe("start" + content + "end");
});

test("allows appends but rejects stale, ambiguous, cross-session or malformed references", () => {
  const record = session("🍕match");
  const { anchor } = findMatchingMessage(record, "match")!;
  expect(readMessagePage(session("🍕match", "next"), anchor)?.messages).toHaveLength(2);
  expect(readMessagePage({ ...record, id: "another" }, anchor)).toBeUndefined();
  expect(readMessagePage(session(), anchor)).toBeUndefined();
  expect(readMessagePage(session("edited"), anchor)).toBeUndefined();
  expect(readMessagePage(session({ content: "🍕match", createdAt: "2026-02-01" }), anchor)).toBeUndefined();
  expect(readMessagePage(session("🍕match", { id: "msg-0" }), anchor)).toBeUndefined();
  for (const offset of [-1, 1, 2.5, 100]) {
    expect(readMessagePage(record, { ...anchor, offset })).toBeUndefined();
  }
});

test("resolves an exact legacy reply using the client projection and rejects changed or ambiguous targets", () => {
  const record = session("question", { role: "assistant", content: "answer" });
  record.requests = [{
    requestId: "prior", sessionId: record.id, createdAt, updatedAt: createdAt, status: "completed", lastSeqNo: 1,
    events: [{ seqNo: 1, type: "completed", requestId: "prior", timestamp: createdAt, payload: { output: "answer" } }],
  }];
  record.title = record.id;
  const { anchor } = findMatchingMessage(record, "answer")!;
  expect(resolveMessageCitation(record, anchor)).toEqual({
    sessionId: record.id, requestId: "prior", messageId: "1", createdAt: Date.parse(createdAt), title: "Previous chat",
  });
  record.title = " A\n  " + "b".repeat(120);
  expect(resolveMessageCitation(record, anchor)?.title).toBe("A " + "b".repeat(78));
  record.messages.push({ ...record.messages[0]!, id: "1" });
  expect(resolveMessageCitation(record, anchor)).toBeUndefined();
  record.messages.pop();
  record.messages[1]!.content = "another answer";
  expect(resolveMessageCitation(record, anchor)).toBeUndefined();
});
