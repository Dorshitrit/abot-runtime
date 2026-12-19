import { join } from "node:path";
import {
  isProcessOwnerAlive,
  requireCurrentProcessOwnerIdentity,
} from "../../computer-access/companion/process-owner-identity.js";
import { acquireFileLock } from "../adapters/long-term-memory/file-lock/acquisition.js";
import type {
  LocalRuntimeConnection,
  LocalRuntimeConnectionOptions,
} from "./contracts.js";
import {
  ensurePrivateRuntimeDirectory,
  removeLocalRuntimeEndpoint,
  writeLocalRuntimeEndpoint,
} from "./endpoint.js";
import { startLocalRuntimeOwnerServer } from "./owner-server.js";
import { createReconnectableRuntimeConnection } from "./reconnectable-connection.js";
import { releaseRuntimeOwnerWhenIdle } from "./owner-retirement.js";
import {
  connectToPublishedRuntimeOwner,
  connectToRuntimeOwner,
  waitForRuntimeOwnerElection,
} from "./startup-connection.js";

export type {
  LocalRuntimeCallHandler,
  LocalRuntimeConnection,
  LocalRuntimeConnectionOptions,
  LocalRuntimeOwner,
  LocalRuntimePeer,
} from "./contracts.js";

export async function createLocalRuntimeConnection(
  options: LocalRuntimeConnectionOptions,
): Promise<LocalRuntimeConnection> {
  if (!options.identity) throw new Error("local_runtime_identity_required");
  await ensurePrivateRuntimeDirectory(options.directory);
  const ownerIdentity = await requireCurrentProcessOwnerIdentity();
  const deadline = Date.now() + (options.startupTimeoutMs ?? 10_000);
  for (;;) {
    const release = await tryAcquireRuntimeOwner(options.directory, ownerIdentity);
    if (release) return establishRuntimeOwner(options, release);
    const connected = await connectToPublishedRuntimeOwner(options, deadline);
    if (connected)
      return createReconnectableRuntimeConnection(
        connected.peer,
        connected.endpoint,
        "client",
      );
    await waitForRuntimeOwnerElection(deadline);
  }
}

async function establishRuntimeOwner(
  options: LocalRuntimeConnectionOptions,
  release: () => Promise<void>,
): Promise<LocalRuntimeConnection> {
  let host:
    | Awaited<ReturnType<typeof startLocalRuntimeOwnerServer>>
    | undefined;
  let owner: Awaited<ReturnType<typeof options.createOwner>> | undefined;
  try {
    owner = await options.createOwner();
    host = await startLocalRuntimeOwnerServer(options.identity, owner);
    await writeLocalRuntimeEndpoint(options.directory, host.endpoint);
    const peer = await connectToRuntimeOwner(
      host.endpoint,
      Date.now() + 10_000,
    );
    return createReconnectableRuntimeConnection(
      peer,
      host.endpoint,
      "owner",
      async () => {
        try {
          await host!.close();
        } finally {
          try {
            await removeLocalRuntimeEndpoint(
              options.directory,
              host!.endpoint.token,
            );
          } finally {
            await releaseRuntimeOwnerWhenIdle(owner, release);
          }
        }
      },
      (scope) => owner?.isIdle?.(scope) === true,
    );
  } catch (error) {
    try {
      if (host) {
        await host.close();
        await removeLocalRuntimeEndpoint(
          options.directory,
          host.endpoint.token,
        );
      } else await owner?.stop();
    } finally {
      await releaseRuntimeOwnerWhenIdle(owner, release);
    }
    throw error;
  }
}

export async function tryAcquireRuntimeOwner(
  directory: string,
  ownerIdentity: string,
): Promise<(() => Promise<void>) | undefined> {
  try {
    return await acquireFileLock(join(directory, "owner"), {
      waitMs: 0,
      ownerIdentity,
      processIsAlive: isProcessOwnerAlive,
      releaseMode: "synchronous",
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "long_term_memory_store_lock_timeout"
    )
      return undefined;
    throw error;
  }
}
