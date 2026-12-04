import type { RoleCallResult, RoleCallState } from "./contracts.js";
import { workerReportResultFingerprint } from "./worker-report-binding.js";

/** Return only the full views actually admitted by these reporters. Following
 * another result's edges here could reopen evidence compacted by a later Worker. */
export function resolveWorkerReportDependencies(
  state: RoleCallState,
  roots: readonly RoleCallResult[],
): readonly RoleCallResult[] {
  if (!roots.some((root) => root.workerReportBinding)) return [];
  const results = new Map(state.results.map((result) => [result.resultRef, result]));
  const represented = new Set(roots.map((result) => result.resultRef));
  const inherited: RoleCallResult[] = [];
  for (const root of roots) {
    const binding = root.workerReportBinding;
    if (!binding) continue;
    if (results.get(root.resultRef) !== root || workerReportResultFingerprint(root) !== binding.summaryFingerprint)
      throw new Error("worker_report_lineage_root_invalid");
    for (const reference of binding.dependencies) {
      const source = results.get(reference.resultRef);
      if (!source || source.producerCallId !== reference.producerCallId ||
          workerReportResultFingerprint(source) !== reference.summaryFingerprint)
        throw new Error("worker_report_lineage_source_invalid");
      if (represented.has(reference.resultRef)) continue;
      represented.add(source.resultRef);
      inherited.push(source);
    }
  }
  return inherited;
}
