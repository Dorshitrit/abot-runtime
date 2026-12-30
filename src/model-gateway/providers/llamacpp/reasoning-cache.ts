import { createHash } from "node:crypto";
import type { ModelProfile } from "../../types.js";
import { resolveLlamaCppProviderSettings, resolveLlamaCppUrls } from "./settings.js";
import { probeLlamaReasoning } from "./reasoning-probe.js";
import type { LlamaTemplateReasoning } from "./template-reasoning.js";

export type LlamaBinding = { baseUrl: string; model: string; apiKey?: string };
type Entry = {
  detected?: LlamaTemplateReasoning;
  managed?: LlamaTemplateReasoning;
  owner?: symbol;
  refreshAfter: number;
  expires: number;
  pending?: Promise<void>;
};

// Only derived capabilities are retained. Separate servers, credentials and aliases
// must not inherit each other's controls, even if the user reuses a provider ID.
const entries = new Map<string, Entry>();
const capacity = 512;
export function llamaBindingKey(binding: LlamaBinding): string {
  const url = resolveLlamaCppUrls(binding.baseUrl.trim()).serverUrl;
  return createHash("sha256").update(JSON.stringify([url, binding.model, binding.apiKey || ""])).digest("hex");
}

function put(id: string, entry: Entry) {
  entries.delete(id);
  if (entries.size >= capacity) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(id, entry);
}

/** Managed evidence is replaced as a unit after validation, including when the
 * template has changed for an existing alias. Old in-flight probes stay detached. */
export function bindManagedReasoning(
  baseUrl: string, apiKey: string, templates: ReadonlyMap<string, LlamaTemplateReasoning | undefined>,
): () => void {
  const owner = Symbol();
  for (const [model, managed] of templates) {
    put(llamaBindingKey({ baseUrl, apiKey, model }), { managed, owner, refreshAfter: 0, expires: Infinity });
  }
  return () => {
    for (const [id, entry] of entries) if (entry.owner === owner) entries.delete(id);
  };
}

export function cachedLlamaReasoning(binding: LlamaBinding): LlamaTemplateReasoning | undefined {
  const entry = entries.get(llamaBindingKey(binding));
  if (!entry || entry.expires <= Date.now()) return undefined;
  return entry.detected ?? entry.managed;
}

export function invocationTemplateReasoning(profile: ModelProfile): LlamaTemplateReasoning | undefined {
  if (profile.provider !== "llamacpp" || !profile.providerConfig?.baseUrl) return undefined;
  try {
    const { serverUrl, headers } = resolveLlamaCppProviderSettings(profile.providerConfig);
    return cachedLlamaReasoning({
      baseUrl: serverUrl, model: profile.model, apiKey: headers.Authorization?.slice("Bearer ".length),
    });
  } catch {
    // The transport reports invalid connection settings through its normal path.
    return undefined;
  }
}

/** Editor-only refresh. Runtime resolution never blocks on metadata or initiates a load. */
export async function refreshLlamaReasoning(binding: LlamaBinding, signal?: AbortSignal): Promise<void> {
  const id = llamaBindingKey(binding);
  const entry = entries.get(id) ?? { refreshAfter: 0, expires: 0 };
  if (entry.pending) return entry.pending;
  if (entry.refreshAfter > Date.now() || signal?.aborted) return;
  put(id, entry);
  entry.pending = probeLlamaReasoning({ ...binding, signal }).then(result => {
    if (signal?.aborted) return;
    const now = Date.now();
    entry.refreshAfter = now + (result ? 30_000 : 2_000);
    if (!result) return;
    entry.detected = result;
    // External hosts can replace a model without going through ABot's setup.
    if (!entry.owner) entry.expires = now + 30 * 60_000;
  }).finally(() => { delete entry.pending; });
  return entry.pending;
}
