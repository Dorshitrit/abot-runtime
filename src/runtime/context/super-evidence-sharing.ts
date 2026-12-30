import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import { isRecord } from "../validation/strict-record.js";
import type { HandoffRow as Row } from "./super-result-handoff-copies.js";

export type EvidenceCopy = Readonly<{
  scope: object;
  index: number;
  row: Row;
  field: "summary" | "content" | "semanticCheckpoints";
  reference: "summaryReference" | "contentReference" | "semanticCheckpointReference";
  address: Row;
  preferred?: boolean;
}>;

/** One proven identity in one admitted input. Callers validate ownership and
 * supply detached JSON rows in wire order. Never follow or retarget a pointer. */
export function shareVisibleEvidence(copies: readonly EvidenceCopy[], changed: Set<number>): void {
  if (copies.length < 2) return;
  const preferred = copies.filter(copy => copy.preferred);
  if (preferred.length > 1) return;
  const target = preferred[0] ?? copies.at(-1)!;
  const body = target.row[target.field];
  if (body === undefined || body === null) return;
  const addresses = new Set<string>();
  for (const copy of copies) {
    const address = JSON.stringify(copy.address);
    if (addresses.has(address) || copy.scope !== target.scope || copy.row[copy.reference] !== undefined ||
        !isDeepStrictEqual(copy.row[copy.field], body)) return;
    addresses.add(address);
  }
  for (const copy of copies) {
    if (copy === target) continue;
    if (JSON.stringify({ [copy.reference]: target.address }).length >= JSON.stringify({ [copy.field]: body }).length) continue;
    delete copy.row[copy.field];
    copy.row[copy.reference] = target.address;
    changed.add(copy.index);
  }
}

/** Parsing identifies possible collisions, never authority. */
export function readEvidencePacket(message: ChatMessage): Row | undefined {
  if (message.role !== "user" || !message.content.trimStart().startsWith("{")) return;
  let packet: unknown;
  try { packet = JSON.parse(message.content); } catch { return; }
  if (isRecord(packet)) return packet;
}
