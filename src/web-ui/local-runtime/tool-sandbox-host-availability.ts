import { observeSystemHost, readSystemHostFacts } from "../../computer-access/host-observation.js";
import {
  describeSandboxHost, readPassiveSandboxPreparation, readSandboxPreparation, sandboxObservation,
  setupSandboxHost, updateSandboxHost, type SandboxHostPreparation, type SandboxHostStatus,
} from "../../runtime/command-sandbox/host/readiness.js";

const containerSetupUnavailable: SandboxHostStatus = Object.freeze({
  platform: "linux", state: "unavailable",
  message: "Sandbox installation is not supported when ABot runs in Docker. Support is planned for a future release.",
});
const idleContainerPreparation: SandboxHostPreparation = Object.freeze({
  state: "checked", status: containerSetupUnavailable, finishedAt: Date.now(),
});

function isContainerRuntime(): boolean {
  return observeSystemHost(readSystemHostFacts()).environment === "container";
}

function preservesInstalledSandboxStatus(status: SandboxHostStatus): boolean {
  if (status.state === "ready") return true;
  if (status.busy) return true;
  return status.updateAvailable === true;
}

function projectContainerStatus(status: SandboxHostStatus): SandboxHostStatus {
  if (!isContainerRuntime() || preservesInstalledSandboxStatus(status)) return status;
  return containerSetupUnavailable;
}

function projectContainerPreparation(snapshot: SandboxHostPreparation): SandboxHostPreparation {
  if (!isContainerRuntime() || snapshot.state === "preparing") return snapshot;
  if (snapshot.state === "idle") return idleContainerPreparation;
  const status = projectContainerStatus(snapshot.status);
  if (status === snapshot.status) return snapshot;
  return {...snapshot, status};
}

/** Presentation keeps the canonical observation; it never creates another revision owner. */
export async function readToolSandboxHostPreparation(passive: boolean) {
  const snapshot = passive ? await readPassiveSandboxPreparation() : readSandboxPreparation();
  return {preparation: projectContainerPreparation(snapshot), observation: sandboxObservation(snapshot)};
}

async function blockedContainerSetup() {
  if (!isContainerRuntime()) return undefined;
  const snapshot = await readPassiveSandboxPreparation();
  if (snapshot.state === "preparing") return undefined;
  if (snapshot.state !== "idle" && preservesInstalledSandboxStatus(snapshot.status)) return undefined;
  return {status: containerSetupUnavailable, observation: sandboxObservation(snapshot)};
}

/** Only fresh Web UI installation is unavailable; execution and installed updates keep their owners. */
export async function runToolSandboxHostOperation(operation: "status" | "setup" | "update") {
  if (operation === "setup") {
    const blocked = await blockedContainerSetup();
    if (blocked) return blocked;
  }
  let run = describeSandboxHost;
  if (operation === "setup") run = setupSandboxHost;
  if (operation === "update") run = updateSandboxHost;
  const status = await run();
  return {status: projectContainerStatus(status), observation: sandboxObservation(status)};
}
