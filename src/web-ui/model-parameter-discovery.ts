import { isRecord } from "../runtime/config/utils.js";
import {
  cachedLlamaReasoning, llamaBindingKey, refreshLlamaReasoning, type LlamaBinding,
} from "../model-gateway/providers/llamacpp/reasoning-cache.js";
import { resolveLlamaCppUrls } from "../model-gateway/providers/llamacpp/settings.js";
import { readRuntimeSetupCredential } from "./local-runtime/runtime-setup-credentials.js";
import type { ConfigDashboardSnapshot } from "./config-dashboard-contracts.js";

type Config = Record<string, unknown>;
type Models = Record<string, Config | undefined>;

/** Only saved provider identities can supply an endpoint or its credentials.
 * Preview JSON may select a profile but can never redirect a saved credential. */
export function llamaBindings(snapshot: ConfigDashboardSnapshot, providers: Config) {
  const runtime = snapshot.files.runtime.config.models;
  const saved = isRecord(runtime) && isRecord(runtime.providers) ? runtime.providers : {};
  const connections = new Map<string, Omit<LlamaBinding, "model"> | undefined>();

  function connection(id: string) {
    const provider = Object.hasOwn(saved, id) ? saved[id] : undefined;
    const candidate = Object.hasOwn(providers, id) ? providers[id] : undefined;
    if (!isRecord(candidate) || candidate.type !== "llamacpp" || candidate.connectionChanged) return;
    if (!isRecord(provider) || provider.type !== "llamacpp" || typeof provider.baseUrl !== "string") return;
    try {
      const { serverUrl } = resolveLlamaCppUrls(provider.baseUrl.trim());
      if (provider.apiKeyEnv === undefined) return { baseUrl: serverUrl };
      if (typeof provider.apiKeyEnv !== "string") return;
      const apiKey = readRuntimeSetupCredential(snapshot.rootDir, provider.apiKeyEnv);
      if (apiKey) return { baseUrl: serverUrl, apiKey };
    } catch { /* An incomplete saved connection can still be edited. */ }
  }

  function binding(target: Config): LlamaBinding | undefined {
    const { provider, model } = target;
    if (typeof provider !== "string" || typeof model !== "string" || !model.trim()) return;
    if (!connections.has(provider)) connections.set(provider, connection(provider));
    const settings = connections.get(provider);
    if (settings) return { ...settings, model };
  }

  return {
    read(target: Config) {
      const current = binding(target);
      return current && cachedLlamaReasoning(current);
    },
    async refresh(modelId: string, models: Models, persisted: Models) {
      const selected = models[modelId];
      if (!selected) return;
      const ids = new Set([modelId]);
      if (isRecord(selected.calibration)) {
        for (const step of Object.values(selected.calibration)) {
          if (isRecord(step) && typeof step.profileId === "string") ids.add(step.profileId);
        }
      }
      const pending = new Map<string, LlamaBinding>();
      for (const id of ids) {
        const target = models[id], savedTarget = persisted[id];
        // Never send draft model names to a provider. An unsaved target can
        // use already known template evidence for that binding.
        if (!target || !savedTarget || savedTarget.model !== target.model || savedTarget.provider !== target.provider) continue;
        const current = binding(target);
        if (current) pending.set(llamaBindingKey(current), current);
      }
      if (!pending.size) return;
      const work = pending.values();
      const signal = AbortSignal.timeout(1_500);
      async function processTargets() {
        for (const current of work) {
          if (signal.aborted) return;
          await refreshLlamaReasoning(current, signal);
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, pending.size) }, processTargets));
    },
  };
}
