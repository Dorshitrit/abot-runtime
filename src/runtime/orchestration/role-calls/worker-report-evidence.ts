import type { RoleCallResult, RoleCallState } from "./contracts.js";
import { resolveWorkerReportDependencies } from "./worker-report-lineage.js";

export type WorkerReportEvidence = Readonly<Pick<RoleCallResult,
  "resultRef" | "producerCallId" | "roleId" | "outcome" | "summary">>;

/** Full, admitted report views that are missing from the selected direct-result rows. */
export function projectInheritedWorkerReportEvidence(
  state: RoleCallState, roots: readonly RoleCallResult[],
): ReadonlyMap<string, readonly WorkerReportEvidence[]> {
  const byRoot = new Map<string, readonly WorkerReportEvidence[]>();
  const missing = new Map(resolveWorkerReportDependencies(state, roots).map((result) => [result.resultRef, result]));
  if (!missing.size) return byRoot;
  for (const root of roots) {
    if (!root.workerReportBinding) continue;
    const inherited: WorkerReportEvidence[] = [];
    for (const reference of root.workerReportBinding.dependencies) {
      const result = missing.get(reference.resultRef);
      if (!result) continue;
      missing.delete(reference.resultRef);
      const { resultRef, producerCallId, roleId, outcome, summary } = result;
      inherited.push(Object.freeze({ resultRef, producerCallId, roleId, outcome, summary }));
    }
    if (inherited.length) byRoot.set(root.resultRef, Object.freeze(inherited));
  }
  return byRoot;
}
