import { anthropicRequestHeaders, resolveAnthropicProviderSettings } from "./settings.js";
import { SUPPORTED_ANTHROPIC_MODELS } from "./supported-models.js";

const MODEL_PAGE_LIMIT = 1000;

export type AnthropicModelCatalogOptions = Readonly<{
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}>;

function readModelIds(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("anthropic_model_catalog_invalid");
  const data = (body as Record<string, unknown>).data;
  if (!Array.isArray(data)) throw new Error("anthropic_model_catalog_invalid");
  return data.flatMap((entry: unknown) => {
    const id = entry && typeof entry === "object" ? (entry as Record<string, unknown>).id : undefined;
    return typeof id === "string" ? [id] : [];
  });
}

/**
 * Metadata only: lists the models this key can use and keeps the ones the
 * adapter supports. It never invokes a model and never stores the key.
 */
export async function inspectAnthropicModelCatalog(options: AnthropicModelCatalogOptions): Promise<string[]> {
  const { baseUrl } = resolveAnthropicProviderSettings(options.baseUrl ? { type: "anthropic", baseUrl: options.baseUrl } : undefined);
  const response = await (options.fetchImpl ?? fetch)(`${baseUrl}/models?limit=${MODEL_PAGE_LIMIT}`, {
    method: "GET",
    headers: anthropicRequestHeaders(options.apiKey),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`anthropic_model_catalog_unavailable: ${response.status}`);
  const available = new Set(readModelIds(await response.json()));
  return SUPPORTED_ANTHROPIC_MODELS.filter((model) => available.has(model));
}
