import { resolveModelOutputFailure } from "../../model/invalid-output-failure.js";
import { ModelOutputIncompleteError } from "../../model/provider-completion.js";
import { foldSuperCompactionSource } from "./source-fold.js";
import { SuperCompactionInputBudgetExceededError } from "./windows.js";

/** Only a corrective fold of an already verified checkpoint may fall back to its bound text. */
export async function trySuperCapacityFold(input: Parameters<typeof foldSuperCompactionSource>[0], assertCurrent: () => void) {
  try {
    const folded = await foldSuperCompactionSource(input);
    assertCurrent();
    return folded;
  } catch (error) {
    assertCurrent();
    if (error instanceof SuperCompactionInputBudgetExceededError) return undefined;
    const step = error instanceof ModelOutputIncompleteError ? error.modelStep : resolveModelOutputFailure(error)?.modelStep;
    if (step?.startsWith("super.compact.")) return undefined;
    throw error;
  }
}
