import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hasGmailHomeAccess, loadGmailHomePlugin } from "./plugin.js";

it("loads the bundled Home service against the consumer installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-gmail-home-bundle-"));
  const plugin = loadGmailHomePlugin();
  const service = plugin.createGmailHomeService(root);
  try {
    expect(await service.status()).toMatchObject({ connected: false, phase: "idle" });
    await expect(service.connect({ web: {} })).rejects.toBeInstanceOf(plugin.GmailHomeError);
  } finally {
    service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("honors the consumer's active selection and requires the bundled plugin identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "abot-gmail-home-policy-"));
  const config = join(root, "custom.json");
  try {
    expect(hasGmailHomeAccess(root, config)).toBe(true);
    for (const plugins of [{ enabled: false }, { disabledPluginIds: ["gmail"] },
      { deny: ["gmail.gmail_read_thread"] }, { allow: ["gmail_search"] }]) {
      await writeFile(config, JSON.stringify({ plugins }));
      expect(hasGmailHomeAccess(root, config)).toBe(false);
    }
    await writeFile(config, JSON.stringify({ plugins: { allow: ["gmail"] } }));
    expect(hasGmailHomeAccess(root, config)).toBe(true);
    const consumerGmail = join(root, "plugins", "gmail");
    await mkdir(consumerGmail, { recursive: true });
    await writeFile(join(consumerGmail, "plugin.json"), "{}");
    expect(hasGmailHomeAccess(root, config)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
