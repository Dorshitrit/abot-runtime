import type { ChatMessage } from "../../model-gateway/types.js";
import { resolveRequestBudgetInputTokens, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import type { OptionalProviderContextProjection } from "./context-compaction-contracts.js";
import { resolveReservedInputTarget } from "./context-compaction-budget-measurement.js";

type CountedProviderView = Readonly<{ assessment: RequestMessagesBudgetAssessment; messages: ChatMessage[] }>;

/** Add to the admitted wire only. A count failure or estimator change cannot displace existing evidence. */
export async function assessProviderSupplement(
  base: CountedProviderView,
  supplement: OptionalProviderContextProjection["supplement"],
  tryCount: (messages: ChatMessage[]) => Promise<RequestMessagesBudgetAssessment | undefined>,
  recoveryTarget?: number,
): Promise<CountedProviderView> {
  if (!supplement || !base.assessment.fits) return base;
  const index = base.messages.indexOf(supplement.after);
  if (index < 0) return base;
  const target = (view: RequestMessagesBudgetAssessment) =>
    resolveReservedInputTarget(view, supplement.nextStepReserveTokens, recoveryTarget);
  const used = resolveRequestBudgetInputTokens(base.assessment.budget);
  const room = target(base.assessment) - used;
  if (room <= 0) return base;
  const measured = base.assessment.budget.measuredInputTokens !== undefined;
  let fraction = 1;
  let previous: readonly ChatMessage[] = [];
  // Measure the original, then at most three smaller views. Only send a view that actually fit.
  for (let attempt = 0; attempt < 4; attempt++) {
    const extra = supplement.render(base.messages, fraction);
    if (!extra.length) break;
    if (extra.length === previous.length && extra.every((row, i) => row.content === previous[i]?.content)) {
      // Whole-line rounding can produce the same prefix for two different cuts.
      fraction /= 2;
      continue;
    }
    previous = extra;
    const messages = [...base.messages];
    messages.splice(index + 1, 0, ...extra);
    const assessment = await tryCount(messages);
    if (!assessment || (assessment.budget.measuredInputTokens !== undefined) !== measured) break;
    const total = resolveRequestBudgetInputTokens(assessment.budget);
    if (assessment.fits && total <= target(assessment)) return { messages, assessment };
    if (total <= used) break;
    // The observed cost includes the envelope, which does not shrink like the text.
    fraction *= Math.min(0.75, room / (total - used) * 0.9);
  }
  return base;
}

/** Keep the complete view when it fits. In recovery, every retained subset has its own count. */
export async function assessOptionalProviderProjection(
  projection: OptionalProviderContextProjection,
  count: (messages: readonly ChatMessage[]) => Promise<CountedProviderView>,
  targetInputTokens?: number,
  tryCount: (messages: readonly ChatMessage[]) => Promise<CountedProviderView | undefined> = count,
): Promise<CountedProviderView> {
  const measure = (rows: number) =>
    (projection.optionalCountFallback && rows > 0 ? tryCount : count)(projection.render(rows));
  const full = await measure(projection.rowCount);
  if (!full) return count(projection.render(0));
  const tokens = (view: CountedProviderView) => resolveRequestBudgetInputTokens(view.assessment.budget);
  const fits = (view: CountedProviderView) => view.assessment.fits && (targetInputTokens === undefined || tokens(view) <= targetInputTokens);
  if (fits(full)) return full;
  const comparable = (view: CountedProviderView) =>
    (full.assessment.budget.measuredInputTokens === undefined) === (view.assessment.budget.measuredInputTokens === undefined);

  const floor = await count(projection.render(0));
  if (!comparable(floor) || tokens(floor) >= tokens(full))
    return projection.optionalCountFallback ? floor : full;
  if (!fits(floor)) return floor;
  let best = floor;
  let low = 0;
  let high = projection.rowCount;
  while (high - low > 1) {
    const rows = Math.floor((low + high) / 2);
    const probe = await measure(rows);
    if (!probe || !comparable(probe) || !fits(probe)) {
      high = rows;
      continue;
    }
    best = probe;
    low = rows;
  }
  // If only the final offer was omitted, this candidate was already measured as the full view.
  if (!projection.offerOnSubset || low + 1 === projection.rowCount) return best;
  const offered = await tryCount(projection.offerOnSubset(projection.render(low)));
  return offered && comparable(offered) && fits(offered) ? offered : best;
}
