import { afterEach, expect, test, vi } from "vitest";
import { mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { privateRoot } from "./fixtures.js";
import { discoverOllamaModels } from "../catalog.js";

vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, realpath: vi.fn(actual.realpath) };
});
const roots: string[] = [];
async function setup() {
  const root = await privateRoot(); roots.push(root);
  vi.mocked(homedir).mockReturnValue(root);
  vi.stubEnv("OLLAMA_MODELS", undefined);
  return root;
}
afterEach(async () => {
  vi.mocked(homedir).mockReset(); vi.mocked(realpath).mockReset();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
test.each(["linux", "darwin", "win32"] as const)("missing default Ollama catalog on %s is an empty read-only discovery", async os => {
  const root = await setup();
  await expect(discoverOllamaModels(undefined, os)).resolves.toEqual({ candidates: [], skipped: [] });
  expect(await readdir(root)).toEqual([]);
});
test("an explicitly requested missing catalog remains an error", async () => {
  const root = await setup();
  await expect(discoverOllamaModels(join(root, ".ollama", "models"))).rejects.toMatchObject({ code: "ENOENT" });
});
test("discovery reads manifests from OLLAMA_MODELS with an empty home", async () => {
  const home = await setup(), models = await privateRoot();
  roots.push(models);
  vi.stubEnv("OLLAMA_MODELS", models);
  const manifestDir = join(models, "manifests", "registry.ollama.ai", "library", "from-env");
  await mkdir(manifestDir, { recursive: true });
  await mkdir(join(models, "blobs"));
  await writeFile(join(manifestDir, "latest"), "{}");
  const catalog = await discoverOllamaModels();
  expect(catalog.skipped.map(entry => entry.alias)).toEqual(["from-env:latest"]);
  expect(await readdir(home)).toEqual([]);
});
test("a missing OLLAMA_MODELS is reported, while an explicit directory takes precedence", async () => {
  const root = await setup();
  vi.stubEnv("OLLAMA_MODELS", join(root, "missing"));
  await mkdir(join(root, "blobs"));
  await mkdir(join(root, "manifests"));
  await expect(discoverOllamaModels()).rejects.toMatchObject({ code: "ollama_models_directory_not_found" });
  await expect(discoverOllamaModels(root)).resolves.toEqual({ candidates: [], skipped: [] });
});
test.each(["EACCES", "EIO"])("default catalog lookup preserves %s errors", async code => {
  await setup(); const failure = Object.assign(new Error(code), { code });
  vi.mocked(realpath).mockRejectedValueOnce(failure);
  await expect(discoverOllamaModels()).rejects.toBe(failure);
});
test("a non-directory default catalog is not mistaken for an absent catalog", async () => {
  const root = await setup(); await writeFile(join(root, ".ollama"), "not a directory");
  await expect(discoverOllamaModels()).rejects.toMatchObject({ code: "ENOTDIR" });
});
test("an existing incomplete store remains an error, while a complete empty store is empty", async () => {
  const root = await setup(), models = join(root, ".ollama", "models");
  await mkdir(models, { recursive: true });
  await expect(discoverOllamaModels()).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(join(models, "manifests"));
  await expect(discoverOllamaModels()).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(join(models, "blobs"));
  await expect(discoverOllamaModels()).resolves.toEqual({ candidates: [], skipped: [] });
  expect((await readdir(models)).sort()).toEqual(["blobs", "manifests"]);
});
