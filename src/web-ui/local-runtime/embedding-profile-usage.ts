import { InformationBasketError } from "../../runtime/information-basket/contracts.js";
import type { LongTermMemoryOnboardingService } from "../../runtime/long-term-memory/onboarding/contracts.js";
import type { RuntimeEnvironmentRegistry } from "./environment-registry.js";

type UsageSource = Pick<RuntimeEnvironmentRegistry, "embeddingProfileOwners">;

class ProfileUsageError extends Error {
  readonly statusCode = 409;
}

/** Profile definitions are shared, while Resources chooses a profile per environment. */
export class EmbeddingProfileUsage {
  private pending = Promise.resolve();

  constructor(
    private readonly environments: UsageSource,
    private readonly onboarding: () => LongTermMemoryOnboardingService,
  ) {}

  async read(environmentId: string) {
    const { owners, complete } = this.environments.embeddingProfileOwners();
    const selected = owners.find(owner => owner.id === environmentId);
    const active = selected?.memory;
    const resourceIds = new Set<string>();
    let resourcesVerified = complete;
    let availableProfileIds: string[] | undefined;
    await Promise.all(owners.map(async owner => {
      try {
        const view = await owner.resources.list();
        const profileId = view.settings.embeddingProfileId;
        if (profileId) resourceIds.add(profileId);
        if (owner === selected) availableProfileIds = view.embeddingProfiles.map(profile => profile.id).sort();
      } catch {
        resourcesVerified = false;
      }
    }));
    return {
      resourceProfileIds: [...resourceIds].sort(),
      resourcesVerified,
      ...(availableProfileIds ? { availableProfileIds } : {}),
      ...(active ? { active: {
        enabled: active.enabled,
        emitClientEvents: active.emitClientEvents,
        profileId: active.embeddingProfileId,
      } } : {}),
    };
  }

  // Keep the cross-store check and its mutation together for concurrent browser tabs.
  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const run = this.pending.then(action);
    this.pending = run.then(() => {}, () => {});
    return run;
  }

  removeProfile(profileId: string, abortSignal: AbortSignal) {
    return this.serialize(async () => {
      abortSignal.throwIfAborted();
      const { owners } = this.environments.embeddingProfileOwners();
      if (owners.some(({ memory }) => memory?.enabled && memory.embeddingProfileId === profileId.trim()))
        throw new ProfileUsageError("Choose another memory profile and restart before removing this one.");
      const usage = await this.read("");
      if (usage.resourceProfileIds.includes(profileId.trim()))
        throw new ProfileUsageError("Choose another profile or clear the selection in Resources → Settings before removing this one.");
      if (!usage.resourcesVerified)
        throw new ProfileUsageError("Cannot verify which profiles Resources uses. Check the running environments and try again.");
      return this.onboarding().removeProfile({ profileId, abortSignal });
    });
  }

  updateResources<T>(profileId: string | null, commit: () => Promise<T>) {
    return this.serialize(async () => {
      if (!profileId) return commit();
      // A running environment may still list profiles removed from the saved config.
      const status = await this.onboarding().status();
      if (!status.embeddingProfiles.some(profile => profile.id === profileId))
        throw new InformationBasketError("basket_embedding_profile_unavailable", undefined, 503);
      return commit();
    });
  }
}
