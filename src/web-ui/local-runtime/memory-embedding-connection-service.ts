import { randomUUID } from "node:crypto";
import { readEmbeddingProfileId } from "../../runtime/long-term-memory/onboarding/embedding-profile-id.js";
import type { LongTermMemoryOnboardingStatus } from "../../runtime/long-term-memory/onboarding/contracts.js";
import type { ModelProviderAdapterRegistry } from "../../model-gateway/index.js";
import { createLocalLongTermMemoryOnboardingService } from "../../runtime/adapters/long-term-memory/onboarding-service.js";
import { parseMemoryEmbeddingConnectionInput } from "./memory-embedding-connection-input.js";
import {
  prepareSetupEmbeddingProvider,
  type SavedEmbeddingProvider,
} from "./setup-embedding-provider.js";
import { SetupEmbeddingFailure } from "./setup-embedding-service.js";
import { RuntimeSetupError } from "./runtime-setup-input.js";

// A saved profile may also be used by Resources. Adding a connection must
// never redirect that profile or discard its label and provider options.
function connectionProfileId(status: LongTermMemoryOnboardingStatus, requested: string | undefined, providerId: string, model: string): string {
  const id = readEmbeddingProfileId(requested ?? status.profileId);
  const previous = status.embeddingProfiles.find(profile => profile.id === id);
  if (!previous) return id;
  if (previous.providerId === providerId && previous.model === model) return id;
  return `embedding-${randomUUID()}`;
}

/** Adds an embedding connection without applying onboarding's plugin policy. */
export class MemoryEmbeddingConnectionService {
  constructor(
    private readonly options: {
      rootDir: string;
      getConfigPath: () => string | undefined;
      providerAdapters: ModelProviderAdapterRegistry;
    },
  ) {}

  async enable(body: Record<string, unknown>, abortSignal: AbortSignal) {
    const input = parseMemoryEmbeddingConnectionInput(body);
    abortSignal.throwIfAborted();
    const options = {
      rootDir: this.options.rootDir,
      configPath: this.options.getConfigPath(),
    };
    let savedProvider: SavedEmbeddingProvider | undefined;
    try {
      const prepared = await prepareSetupEmbeddingProvider(options, input);
      savedProvider = prepared.savedProvider;
      abortSignal.throwIfAborted();
      const service = createLocalLongTermMemoryOnboardingService({
        ...options,
        providerAdapters: this.options.providerAdapters,
        backup: false,
      });
      const current = await service.status();
      return await service.enable({
        providerId: prepared.providerId,
        model: input.model,
        profileId: connectionProfileId(current, input.profileId, prepared.providerId, input.model),
        emitClientEvents: input.emitClientEvents ?? current.emitClientEvents,
        abortSignal,
      });
    } catch (error) {
      if (error instanceof RuntimeSetupError) throw error;
      const providerSaved = savedProvider !== undefined;
      const message = providerSaved
        ? "The provider connection is saved, but the embedding check or memory save failed. Memory settings were not changed. Check the model and try again."
        : "The embedding connection could not be saved. Memory settings were not changed.";
      throw new SetupEmbeddingFailure(
        providerSaved,
        400,
        message,
        savedProvider,
      );
    }
  }
}
