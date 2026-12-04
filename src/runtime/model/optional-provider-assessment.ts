import type { ChatMessage } from "../../model-gateway/types.js";
import { resolveRequestBudgetInputTokens, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import type { OptionalProviderContextProjection } from "./context-compaction-contracts.js";

type CountedProviderView = Readonly<{ assessment: RequestMessagesBudgetAssessment; messages: ChatMessage[] }>;

/** Keep the complete view when it fits. In recovery, every retained subset has its own count. */
export async function assessOptionalProviderProjection(
  projection: OptionalProviderContextProjection,
  count: (messages: readonly ChatMessage[]) => Promise<CountedProviderView>,
  targetInputTokens?: number,
): Promise<CountedProviderView> {
  const measure = (rows: number, characters?: number) => count(projection.render(rows, characters));
  const full = await measure(projection.rowCount);
  const tokens = (view: CountedProviderView) => resolveRequestBudgetInputTokens(view.assessment.budget);
  const fits = (view: CountedProviderView) => view.assessment.fits && (targetInputTokens === undefined || tokens(view) <= targetInputTokens);
  if (fits(full)) return full;
  const comparable = (view: CountedProviderView) =>
    (full.assessment.budget.measuredInputTokens === undefined) === (view.assessment.budget.measuredInputTokens === undefined);

  // Try the owner's shortest grounded evidence before omitting a single complete origin.
  let retainedRows = projection.rowCount;
  let evidenceCap: number | undefined;
  let best = full;
  if (projection.maximumEvidenceCharacters !== undefined) {
    const shortest = await measure(retainedRows, 0);
    if (comparable(shortest) && (tokens(shortest) < tokens(full) || fits(shortest))) {
      best = shortest;
      evidenceCap = 0;
    }
  }
  if (!fits(best)) {
    const floor = await measure(0, evidenceCap);
    if (!comparable(floor) || tokens(floor) >= tokens(best)) return best;
    if (!fits(floor)) return floor;
    best = floor;
    retainedRows = 0;
    let high = projection.rowCount;
    while (high - retainedRows > 1) {
      const rows = Math.floor((retainedRows + high) / 2);
      const probe = await measure(rows, evidenceCap);
      if (comparable(probe) && fits(probe)) {
        best = probe;
        retainedRows = rows;
      } else {
        high = rows;
      }
    }
  }
  if (evidenceCap === undefined) return best;
  const maximum = projection.maximumEvidenceCharacters!;
  if (retainedRows < projection.rowCount) {
    const complete = await measure(retainedRows);
    if (comparable(complete) && fits(complete)) return complete;
  }
  let low = 0;
  let high = maximum;
  // Preserve as much evidence as the already-admitted origin inventory permits.
  for (let probe = 0; probe < 6 && high - low > 1; probe++) {
    const cap = Math.floor((low + high) / 2);
    const larger = await measure(retainedRows, cap);
    if (comparable(larger) && fits(larger)) { best = larger; low = cap; }
    else high = cap;
  }
  return best;
}
