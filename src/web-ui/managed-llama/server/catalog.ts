import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { ggufMessages, safeGgufMessage } from "../../app/lib/gguf-inspection-messages.js";
import { openManagedRead } from "../host-files.js";
import { inspectGguf } from "./gguf-metadata.js";
import { inspectTemplate, UnsupportedServerModel, validateServerModel } from "./model-validation.js";
import { hasChatOnlyFiles, serverAlias, serverFailure, serverPath, type ServerModel, type ServerEmbedding } from "./settings.js";

export async function inspectModelCandidate(input: { modelPath: string; alias: string; templatePath?: string; projectorPath?: string }, os = process.platform) {
  const { path, metadata } = await inspectGguf(input.modelPath);
  const architecture = metadata["general.architecture"], capacity = metadata[architecture + ".context_length"];
  if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 512)
    throw new UnsupportedServerModel(ggufMessages.context);
  const pooling = ["", "mean", "cls", "last"][Number(metadata[architecture + ".pooling_type"] ?? 0)];
  const model: ServerModel = { alias: serverAlias(input.alias), modelPath: path,
    contextTokens: Math.min(32768, capacity, 131072), gpuLayers: os === "darwin" ? "auto" : 0 };
  const kind = pooling ? "embedding" : "chat";
  const hasIncompatibleEmbeddingFiles = kind === "embedding" && hasChatOnlyFiles(input);
  if (hasIncompatibleEmbeddingFiles) throw new UnsupportedServerModel(ggufMessages.embeddingFiles);
  if (kind === "embedding") {
    model.contextTokens = Math.min(8192, model.contextTokens);
    const embedding: ServerEmbedding = { ...model, port: 8081, batchTokens: Math.min(512, model.contextTokens), pooling: pooling as ServerEmbedding["pooling"] };
    await validateServerModel(embedding, true);
    return { kind, model: embedding };
  }
  if (input.templatePath) Object.assign(model, await inspectTemplate(input.templatePath));
  if (input.projectorPath) model.projectorPath = serverPath(input.projectorPath);
  return { kind, model: await validateServerModel(model) };
}
async function boundedBytes(path: string): Promise<Buffer> {
  const file = await openManagedRead(path);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1_048_576) throw serverFailure("invalid_model_manifest");
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await file.read(bytes, length, bytes.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length !== stat.size) throw serverFailure("invalid_model_manifest");
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}
async function blob(root: string, descriptor: unknown, verifyDigest = false): Promise<string> {
  const entry = descriptor as { digest?: unknown; size?: unknown };
  if (!entry || typeof entry.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(entry.digest)
    || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size <= 0) throw serverFailure("invalid_model_manifest");
  const path = join(root, "blobs", entry.digest.replace(":", "-"));
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size) throw serverFailure("invalid_model_manifest");
  if (verifyDigest && createHash("sha256").update(await boundedBytes(path)).digest("hex") !== entry.digest.slice(7)) throw serverFailure("invalid_model_manifest");
  return path;
}
async function manifests(root: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [{ path: root, depth: 0 }];
  let entries = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.depth > 8) throw serverFailure("model_catalog_too_large");
    for (const entry of await readdir(current.path, { withFileTypes: true })) {
      if (++entries > 2048) throw serverFailure("model_catalog_too_large");
      const path = join(current.path, entry.name);
      if (entry.isDirectory()) pending.push({ path, depth: current.depth + 1 });
      if (entry.isFile()) found.push(path);
    }
  }
  return found.sort();
}
function isMissingImplicitCatalog(error: unknown, directory: string | undefined): boolean {
  if (directory !== undefined) return false;
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
async function resolveOllamaCatalogRoot(directory: string | undefined): Promise<string | null> {
  const configured = process.env.OLLAMA_MODELS || undefined;
  const path = serverPath(directory ?? configured ?? join(homedir(), ".ollama", "models"));
  try { return serverPath(await realpath(path)); }
  catch (error) {
    if (!isMissingImplicitCatalog(error, directory)) throw error;
    if (configured) throw serverFailure("ollama_models_directory_not_found");
    return null;
  }
}
export function manualModelInspectionFailure(error: unknown): string {
  if (error instanceof UnsupportedServerModel) return safeGgufMessage(error.reason);
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT": case "ENOTDIR": return ggufMessages.missing;
    case "EACCES": case "EPERM": return ggufMessages.permission;
    case "invalid_gguf_metadata": return ggufMessages.metadata;
    case "invalid_server_settings": return ggufMessages.settings;
    default: return ggufMessages.unknown;
  }
}
function skippedModelReason(error: unknown): string {
  if (error instanceof UnsupportedServerModel) return error.reason;
  if (error instanceof SyntaxError) return "Unreadable Ollama metadata.";
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT": return "A local file is missing. Check the model in Ollama.";
    case "EACCES": case "EPERM": return ggufMessages.permission;
    case "invalid_model_manifest": return "Invalid Ollama manifest or incomplete model files.";
    case "invalid_gguf_metadata": return ggufMessages.metadata;
    case "invalid_server_settings": return "Unsupported name or path. Try a GGUF file with a different name.";
    default: return "Could not read this model. Check the installation in Ollama.";
  }
}
export async function discoverOllamaModels(directory?: string, os = process.platform) {
  const root = await resolveOllamaCatalogRoot(directory);
  if (root === null) return { candidates: [], skipped: [] };
  const manifestRoot = join(root, "manifests");
  if (await realpath(manifestRoot) !== manifestRoot || await realpath(join(root, "blobs")) !== join(root, "blobs")) throw serverFailure("invalid_model_manifest");
  const candidates: Awaited<ReturnType<typeof inspectModelCandidate>>[] = [], skipped: { alias: string; reason: string }[] = [];
  for (const path of await manifests(manifestRoot)) {
    const parts = relative(manifestRoot, path).split(sep);
    if (parts.length < 4) continue;
    const [registry, namespace, ...name] = parts;
    const tag = name.pop();
    const prefix = registry === "registry.ollama.ai" && namespace === "library" ? "" : registry + "/" + namespace + "/";
    const alias = prefix + name.join("/") + ":" + tag;
    try {
      const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await boundedBytes(path)));
      if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers) || manifest.layers.length > 128) throw serverFailure("invalid_model_manifest");
      const configuration = JSON.parse((await boundedBytes(await blob(root, manifest.config, true))).toString("utf8"));
      if (configuration.model_format !== "gguf") throw new UnsupportedServerModel("No local GGUF model. Try connecting to Ollama directly.");
      const weights = manifest.layers.filter((layer: { mediaType?: string }) => layer?.mediaType === "application/vnd.ollama.image.model");
      const projectors = manifest.layers.filter((layer: { mediaType?: string }) => layer?.mediaType === "application/vnd.ollama.image.projector");
      if (weights.length !== 1 || projectors.length > 1)
        throw new UnsupportedServerModel("Expected one local model file and at most one vision projector.");
      candidates.push(await inspectModelCandidate({ alias, modelPath: await blob(root, weights[0]),
        ...(projectors.length ? { projectorPath: await blob(root, projectors[0]) } : {}) }, os));
      if (candidates.length > 64) throw serverFailure("model_catalog_too_large");
    } catch (error) {
      if ((error as { code?: string }).code === "model_catalog_too_large") throw error;
      skipped.push({ alias, reason: skippedModelReason(error) });
    }
  }
  return { candidates, skipped };
}
