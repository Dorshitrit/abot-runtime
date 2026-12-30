import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { tarFixture } from "./__tests__/archive-fixture.js";
import type { Downloader, Release } from "./contracts.js";
import { LlamaInstaller } from "./install.js";
import type { LifecycleDependencies } from "./lifecycle.js";
import * as releases from "./release.js";
import { privateRoot, serverSettings, writeGguf } from "./server/__tests__/fixtures.js";
import { ManagedLlamaServerManager } from "./server/manager.js";
import { ServerStateStore } from "./server/state-store.js";
import { ManagedLlamaService } from "./service.js";

afterEach(() => { vi.restoreAllMocks(); });

test.each([
  { os: "darwin", arch: "arm64", suffix: "macos-arm64.tar.gz" },
  { os: "linux", arch: "x64", suffix: "ubuntu-x64.tar.gz" },
  { os: "win32", arch: "x64", suffix: "win-cpu-x64.zip" },
])("keeps the previous $os $arch receipt discoverable across the update", ({ os, arch, suffix }) => {
  const platform = { os, arch };
  const current = releases.selectRelease(platform);
  const previous = releases.previousRelease(platform);
  expect(current.tag).toBe("b13805");
  expect(previous).toMatchObject({ tag: "b12608", name: "llama-b12608-bin-" + suffix });
  for (const release of [previous!, current]) {
    expect(release.url).toBe("https://github.com/ggml-org/llama.cpp/releases/download/" + release.tag + "/" + release.name);
    expect(release.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(release.size).toBeGreaterThan(0);
  }
  expect(current.sha256).not.toBe(previous!.sha256);
});

test("Intel Macs remain on the existing release without an update offer", () => {
  const platform = { os: "darwin", arch: "x64" };
  expect(releases.selectRelease(platform)).toMatchObject({ tag: "b12608", name: "llama-b12608-bin-macos-x64.tar.gz" });
  expect(releases.previousRelease(platform)).toBeUndefined();
});

function syntheticRelease(tag: string, bytes: Buffer): Release {
  return { tag, name: tag + ".tar.gz", url: "https://example.invalid/" + tag,
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function* archiveStream(bytes: Buffer) { yield bytes; }

// Inspect the selected executable at each launch. No synthetic executable is run.
function recordLaunches(launched: string[]) {
  return ({ installer }: LifecycleDependencies) => {
    let ownsProcess = false;
    const connection = { baseUrl: "http://127.0.0.1:18080", model: "chat:one", contextWindowTokens: 4096, apiKey: "fixture" };
    const stop = async () => { ownsProcess = false; };
    return {
      async start() {
        const installed = await installer.inspect();
        if (!installed) throw new Error("Missing executable at launch");
        launched.push(installed.executable);
        ownsProcess = true;
        return connection;
      },
      stop, close: stop,
      readyConnection: () => ownsProcess ? connection : null,
      status: () => ({ phase: ownsProcess ? "ready" as const : "stopped" as const, closed: false, ownsProcess }),
    };
  };
}

async function upgradeFixture() {
  const root = await privateRoot();
  const directory = join(root, ".abot-managed-llama");
  const owners: Array<{ close(): Promise<void> }> = [];
  onTestFinished(async () => {
    try { for (const owner of owners.reverse()) await owner.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const oldBytes = tarFixture(false), newBytes = tarFixture(true);
  const previous = syntheticRelease("b12608", oldBytes), current = syntheticRelease("b13805", newBytes);
  vi.spyOn(releases, "selectRelease").mockReturnValue(current);
  vi.spyOn(releases, "previousRelease").mockReturnValue(previous);
  const oldInstaller = new LlamaInstaller(directory, previous, async () => archiveStream(oldBytes));
  const old = await oldInstaller.install();
  const download = vi.fn<Downloader>(async () => archiveStream(newBytes));
  const newInstaller = new LlamaInstaller(directory, current, download);
  const launched: string[] = [];
  const createLifecycle = recordLaunches(launched);
  function openService() {
    const service = new ManagedLlamaService(root, { platform: { os: "darwin", arch: "arm64" }, download, createLifecycle });
    owners.push(service);
    return service;
  }
  function openManager(service: ManagedLlamaService) {
    const manager = new ManagedLlamaServerManager(root, service, { createLifecycle });
    owners.push(manager);
    return manager;
  }
  return { root, directory, old, previous, current, oldInstaller, newInstaller, download, launched, openService, openManager };
}

test("automatic router and embedding startup uses the previous engine until an explicit idle update", async () => {
  const f = await upgradeFixture();
  const settings = serverSettings(f.root);
  settings.startup = "with-abot";
  settings.embedding = { ...settings.models[0]!, alias: "embed", modelPath: join(f.root, "embed.gguf"),
    port: 18081, pooling: "mean", batchTokens: 512 };
  await writeGguf(settings.models[0]!.modelPath);
  await writeGguf(settings.embedding.modelPath, [["llama.pooling_type", 1]]);
  const store = new ServerStateStore(f.directory);
  const saved = await store.save(settings, null);
  const service = f.openService(), manager = f.openManager(service);
  await manager.initialize();
  expect(service.status()).toMatchObject({ installation: "installed", installedRelease: f.previous });
  expect(manager.status()).toMatchObject({ phase: "ready", release: f.current, installedRelease: f.previous });
  expect(f.launched).toEqual([f.old.executable, f.old.executable]);
  const chat = manager.connection("chat:one"), embedding = manager.embeddingConnection();
  expect(chat).toMatchObject({ baseUrl: "http://127.0.0.1:18080", apiKey: saved.apiKey, revision: saved.revision });
  expect(embedding).toMatchObject({ baseUrl: "http://127.0.0.1:18081", apiKey: saved.apiKey, revision: saved.revision });
  await expect(manager.install()).rejects.toMatchObject({ code: "busy" });
  expect(f.download).not.toHaveBeenCalled();

  await manager.stop();
  await manager.install();
  expect(f.download).toHaveBeenCalledOnce();
  expect(f.download.mock.calls[0]![0]).toEqual(f.current);
  expect(f.launched).toHaveLength(2);
  expect(manager.status()).not.toHaveProperty("installedRelease");
  expect(service.status()).not.toHaveProperty("installedRelease");
  const updated = await f.newInstaller.inspect();
  expect(updated?.release).toEqual(f.current);
  await manager.start();
  expect(f.launched.slice(2)).toEqual([updated!.executable, updated!.executable]);
  expect(manager.connection("chat:one")).toEqual(chat);
  expect(manager.embeddingConnection()).toEqual(embedding);
  expect(await store.read()).toEqual(saved);
  expect(await f.oldInstaller.inspect()).toEqual(f.old);

  await manager.close();
  await service.close();
  const reopened = f.openManager(f.openService());
  await reopened.initialize();
  expect(f.launched.slice(4)).toEqual([updated!.executable, updated!.executable]);
  expect(reopened.connection("chat:one")).toEqual(chat);
  expect(f.download).toHaveBeenCalledOnce();
}, 180_000);

test("a rejected download preserves the previous launch and a successful retry switches the legacy lifecycle", async () => {
  const f = await upgradeFixture(), service = f.openService();
  const launch = { ...serverSettings(f.root).models[0]!, port: 18080 };
  await writeGguf(launch.modelPath);
  await service.refreshStatus();
  await service.start(launch);
  expect(f.launched).toEqual([f.old.executable]);
  await service.stop();
  expect(f.download).not.toHaveBeenCalled();

  f.download.mockResolvedValueOnce(archiveStream(Buffer.alloc(f.current.size)));
  await expect(service.install()).rejects.toMatchObject({ code: "install_failed" });
  expect(await f.newInstaller.inspect()).toBeNull();
  expect(await f.oldInstaller.inspect()).toEqual(f.old);
  await service.start(launch);
  expect(f.launched).toEqual([f.old.executable, f.old.executable]);
  await service.stop();
  await service.install();
  await service.start(launch);
  const updated = await f.newInstaller.inspect();
  expect(updated?.release).toEqual(f.current);
  expect(f.launched[2]).toBe(updated!.executable);
  expect(f.download).toHaveBeenCalledTimes(2);
}, 180_000);

test("a previous receipt missing its executable cannot authorize adoption of private storage", async () => {
  const f = await upgradeFixture();
  await rm(f.old.executable);
  const service = f.openService();
  await expect(service.refreshStatus()).rejects.toThrow();
  await expect(service.install()).rejects.toThrow();
  expect(f.download).not.toHaveBeenCalled();
  expect(f.launched).toEqual([]);
}, 180_000);
