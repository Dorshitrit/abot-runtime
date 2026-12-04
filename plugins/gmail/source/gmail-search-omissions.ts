import { GmailMcpError, isRecord } from "./gmail-read-errors.js";

const reasons = [
  "OMISSION_REASON_UNSPECIFIED", "SPAM", "CONFIDENTIAL", "ENCRYPTED",
  "SUSPICIOUS_SENDER", "SUSPICIOUS_CONTENT", "PROMPT_INJECTION_SUSPECTED", "DATA_PROTECTION_POLICY",
] as const;
type Reason = typeof reasons[number] | "OTHER";

export function projectGmailSearchOmissions(raw: unknown) {
  if (raw === undefined) return { providerReportedOmissions: false };
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const entries = raw.omittedReasonCounts;
  if (entries === undefined) return { providerReportedOmissions: true };
  if (!Array.isArray(entries) || entries.length > 64) throw new GmailMcpError("invalid_response");
  if (!entries.length) return { providerReportedOmissions: true };

  const lowerBoundsByReason: Partial<Record<Reason, number>> = {};
  let totalLowerBound = 0;
  for (const entry of entries) {
    if (!isRecord(entry)) throw new GmailMcpError("invalid_response");
    const count = entry.omittedCount;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 2_147_483_647) {
      throw new GmailMcpError("invalid_response");
    }
    // New Google enum values share a fixed label; never project a provider-defined key.
    const reason = reasons.find((known) => known === entry.reason) ?? "OTHER";
    lowerBoundsByReason[reason] = (lowerBoundsByReason[reason] ?? 0) + count;
    totalLowerBound += count;
  }
  return { providerReportedOmissions: true, pageOmissions: { totalLowerBound, lowerBoundsByReason } };
}

export type HomeOmissionState = { totals: [string, number][]; reasons: Reason[] };
export function collectHomeSearchOmissions(saved?: HomeOmissionState) {
  const totalsByQuery = new Map<string, number>(saved?.totals);
  const confirmedReasons = new Set<Reason>(saved?.reasons);
  return {
    addPage(query: string, raw: unknown) {
      const report = projectGmailSearchOmissions(raw);
      if (!report.providerReportedOmissions) return;
      // Google sends omittedContent only when at least one thread was omitted.
      const pageMinimum = Math.max(1, report.pageOmissions?.totalLowerBound ?? 0);
      totalsByQuery.set(query, (totalsByQuery.get(query) ?? 0) + pageMinimum);
      for (const reason of reasons) {
        if (reason !== "OMISSION_REASON_UNSPECIFIED" && (report.pageOmissions?.lowerBoundsByReason[reason] ?? 0) > 0)
          confirmedReasons.add(reason);
      }
    },
    snapshot(): HomeOmissionState { return { totals: [...totalsByQuery], reasons: [...confirmedReasons] }; },
    summary() {
      if (!totalsByQuery.size) return undefined;
      // The narrowed date search can repeat threads from the original inbox search.
      return { minimumCount: Math.max(...totalsByQuery.values()), reasons: [...confirmedReasons] };
    },
  };
}
