import { isPlainObject } from "../../structured-output/format-contract.js";
import { resolveLlamaCppUrls } from "./settings.js";
import { reasoningFromProps, type LlamaTemplateReasoning } from "./template-reasoning.js";

const MAX_METADATA_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 1_000;

type Metadata = Record<string, unknown>;
type ReadMetadata = (path: string) => Promise<Metadata | undefined>;

async function readMetadata(response: Response, signal: AbortSignal): Promise<Metadata | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (!response.ok || response.redirected || signal.aborted) return undefined;
    if (Number(response.headers.get("content-length")) > MAX_METADATA_BYTES) return undefined;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_METADATA_BYTES) return undefined;
      chunks.push(next.value);
    }
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return isPlainObject(body) ? body : undefined;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function uniqueModel(entries: unknown[], name: string): Metadata | undefined {
  const matches = entries.filter(isPlainObject).filter((entry) => {
    if (typeof entry.id !== "string" || !entry.id.trim()) return false;
    if (entry.id === name) return true;
    return Array.isArray(entry.aliases) && entry.aliases.includes(name);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function canReadRouterChild(entry: Metadata): boolean {
  if (!isPlainObject(entry.status) || entry.status.failed === true) return false;
  return entry.status.value === "loaded" || entry.status.value === "sleeping";
}

function hasModelIdentity(props: Metadata | undefined): props is Metadata & { model_alias: string } {
  if (!props || props.role !== undefined) return false;
  return typeof props.model_alias === "string" && !!props.model_alias.trim();
}

async function discoverReasoning(model: string, get: ReadMetadata): Promise<LlamaTemplateReasoning | undefined> {
  // Unqualified /props never selects a router child. Standalone servers return
  // the canonical name here, while secondary aliases live in /models.
  const root = await get("/props");
  if (!root) return undefined;
  const router = root.role === "router";
  if (!router && !hasModelIdentity(root)) return undefined;
  if (!router && root.model_alias === model) return reasoningFromProps(root);

  const entries = (await get("/models"))?.data;
  if (!Array.isArray(entries)) return undefined;
  const target = uniqueModel(entries, model);
  if (!target) return undefined;
  if (router && !canReadRouterChild(target)) return undefined;
  if (!router && (entries.length !== 1 || target.status !== undefined)) return undefined;

  // The child can be evicted after /models. Disallow loading on the GET too.
  const props = router ? await get(`/props?model=${encodeURIComponent(model)}&autoload=false`) : root;
  if (!hasModelIdentity(props)) return undefined;
  if (uniqueModel(entries, props.model_alias) !== target) return undefined;
  return reasoningFromProps(props);
}

/** Optional metadata only. Never generate a prompt or forward a provider error to the caller. */
export async function probeLlamaReasoning(params: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<LlamaTemplateReasoning | undefined> {
  if (params.signal?.aborted || !params.model.trim()) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
  try {
    const { serverUrl } = resolveLlamaCppUrls(params.baseUrl.trim());
    const headers: Record<string, string> = { Accept: "application/json" };
    if (params.apiKey) headers.Authorization = `Bearer ${params.apiKey}`;
    const fetchImpl = params.fetchImpl ?? fetch;
    const get: ReadMetadata = async (path) => {
      signal.throwIfAborted();
      const response = await fetchImpl(serverUrl + path, { method: "GET", headers, redirect: "error", signal });
      return readMetadata(response, signal);
    };
    const stopped = new Promise<undefined>((resolve) => {
      signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    return await Promise.race([discoverReasoning(params.model, get), stopped]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
