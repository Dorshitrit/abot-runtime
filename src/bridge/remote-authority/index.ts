import type { RuntimeConfig } from "../../runtime/ports.js";
import { createAuthorityChannels } from "./channels.js";
import { createAuthorityManagement } from "./management.js";
import { createAuthorityPairing } from "./pairing.js";
import { createAuthorityStore } from "./store.js";

export { REMOTE_AUTHORITY_FEATURE } from "./contracts.js";
export type {
  AcceptedAuthorityCommand, AuthorityFrame, RemoteAuthorityBinding,
  RemoteAuthorityInvitation, RemoteAuthorityStatus,
} from "./contracts.js";

/** The local authority owns trust; relay credentials never initialize or replace it. */
export function createRemoteAuthority(config: Pick<RuntimeConfig, "paths">, options: { now?: () => number } = {}) {
  if (!config?.paths?.runtimeDir) throw new Error("remote_authority_store_unavailable");
  const now = options.now ?? Date.now;
  const store = createAuthorityStore(config.paths.runtimeDir);
  const channels = createAuthorityChannels(store, now);
  const management = createAuthorityManagement(store, now, channels.invalidate);
  return {
    ...management,
    pair: createAuthorityPairing(store, now),
    hello: channels.hello,
    accept: channels.accept,
    message: channels.message,
    close: channels.close,
    disconnect: channels.disconnect,
  };
}

export type RemoteAuthority = ReturnType<typeof createRemoteAuthority>;
