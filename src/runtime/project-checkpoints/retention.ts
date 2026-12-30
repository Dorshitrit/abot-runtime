import { checkpointLimits } from "./contracts.js";

/** Keep the newest contiguous history which fits both caps. */
export function retainedCheckpointIds(
  newestFirst: readonly {id: string; createdAt: string; storedBytes: number}[], now: number,
  expiresAt?: (createdAt: number) => number,
) {
  const retained = new Set<string>();
  let total = 0;
  for (const point of newestFirst) {
    const created = Date.parse(point.createdAt);
    const expired = expiresAt ? expiresAt(created) <= now : created < now - checkpointLimits.ageMs;
    if (expired) continue;
    if (retained.size >= checkpointLimits.points || total + point.storedBytes > checkpointLimits.storedBytes) break;
    retained.add(point.id);
    total += point.storedBytes;
  }
  return retained;
}
