import { lstatSync } from "node:fs";
import { isWslHostRuntime, readSystemHostFacts } from "../../../computer-access/host-observation.js";

/** Keep previously provisioned Linux installations on their original attestation path. */
export function usesManagedWindowsSandbox(): boolean {
  if (process.platform !== "linux" || !isWslHostRuntime(readSystemHostFacts())) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  try {
    return !lstatSync("/usr/local/lib/abot-sandbox/installation-" + uid, {throwIfNoEntry: false});
  } catch {
    // An unreadable installation must not silently change owners.
    return false;
  }
}
