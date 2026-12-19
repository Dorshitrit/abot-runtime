import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createLocalRuntimeOwner } from "../../local-host/app-owner.js";
import { resetDebugLoggerConfig } from "../../observability/debug-logger.js";
import { makeOwnerControlPeer } from "../support/local-runtime-owner-peer.js";
import {
  createRuntimeConfig,
  disposeCompositionFixtures,
} from "../support/runtime-composition-fixture.js";

afterEach(async () => {
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
});

test("the owner only acknowledges an empty legacy Web registration and leaves saved screens untouched", async () => {
  const config = await createRuntimeConfig();
  const directory = join(config.paths.runtimeDir, "spark-home");
  const files = {
    "preferences.json": JSON.stringify({ schemaVersion: 1, revision: 2, mode: "spark_home" }),
    "screen.json": JSON.stringify({ schemaVersion: 1, revision: 1, html: "<p>Saved</p>", updatedAt: "2026-12-01T00:00:00Z" }),
    "settings.json": JSON.stringify({ personalInstructions: "Saved instructions" }),
    "last-run.json": JSON.stringify({ status: "awaiting_approval" }),
  };
  await mkdir(directory);
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(directory, name), bytes);

  const owner = await createLocalRuntimeOwner(config);
  const client = makeOwnerControlPeer("legacy-web");
  const peer = { ...client.peer, onClose: vi.fn(client.peer.onClose) };
  try {
    await expect(owner.call("sparkHomeHost.register", [], peer)).resolves.toBeNull();
    expect(peer.onClose).not.toHaveBeenCalled();
    expect(client.callClient).not.toHaveBeenCalled();
    await expect(owner.call("sparkHomeHost.register", [true], peer)).rejects.toThrow("local_runtime_method_unknown");
    for (const method of [
      "sparkHome.read", "sparkHomePreferences.read", "sparkHomeSettings.update",
      "sparkHomeGeneration.start", "sparkHomeGeneration.decideApproval",
    ]) {
      await expect(owner.call(method, [], peer)).rejects.toThrow("local_runtime_method_unknown");
    }
    await expect(owner.call("sessions.getAllSessions", [], peer)).resolves.toEqual([]);
  } finally {
    client.close();
    await owner.stop();
    await owner.whenIdle?.();
  }

  expect((await readdir(directory)).sort()).toEqual(Object.keys(files).sort());
  for (const [name, bytes] of Object.entries(files)) {
    expect(await readFile(join(directory, name), "utf8")).toBe(bytes);
  }
});
