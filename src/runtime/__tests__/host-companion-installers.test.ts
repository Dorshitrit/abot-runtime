import { execFileSync } from "node:child_process";
import JSZip from "jszip";
import { describe, expect, test } from "vitest";
import {
  InstallerInputError,
  renderCompanionInstaller,
} from "../../web-ui/system-host-setup/installers.js";
import type { CompanionInstallerInput } from "../../web-ui/system-host-setup/installer-contract.js";
import { COMPANION_NODE_DISTRIBUTIONS } from "../../web-ui/system-host-setup/node-distribution.js";

const input = {
  platform: "linux" as const,
  url: "http://abot-qa.localhost:5184",
  code: "a".repeat(43),
  bundleSha256: "b".repeat(64),
  expiresAt: "2099-01-01T00:00:00.000Z",
};
describe("downloaded host companion setup", () => {
  test("Windows cannot generate a standalone installer", async () => {
    const retired = { ...input, platform: "windows" } as unknown as CompanionInstallerInput;
    await expect(renderCompanionInstaller(retired)).rejects.toBeInstanceOf(InstallerInputError);
  });

  test("Linux remains a shell download and parses without running setup", async () => {
    const result = await renderCompanionInstaller({
      ...input,
      platform: "linux",
    });
    expect(result.filename).toBe("ABot-Connect-Computer-Linux.sh");
    expect(result.mimeType).toBe("application/x-sh");
    const script = Buffer.from(result.contentBase64, "base64").toString("utf8");
    execFileSync("/bin/bash", ["-n"], { input: script });
    expect(script).toContain(`companion-${input.bundleSha256}.mjs`);
    expect(script).toContain(
      JSON.stringify({ url: input.url, code: input.code }),
    );
  });

  test("Mac download contains an executable command file and parses without running setup", async () => {
    const result = await renderCompanionInstaller({
      ...input,
      platform: "macos",
    });
    expect(result.filename).toMatch(/\.zip$/u);
    const zip = await JSZip.loadAsync(result.contentBase64, { base64: true });
    const entries = Object.values(zip.files);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.name).toBe("ABot-Connect-Computer.command");
    expect(Number(entry.unixPermissions) & 0o777).toBe(0o755);
    const script = await entry.async("string");
    execFileSync("/bin/bash", ["-n"], { input: script });
    expect(script).toContain("--resolve 'abot-qa.localhost:5184:127.0.0.1'");
    expect(script).toContain("curl --config -");
    expect(script).not.toContain("--header");
    expect(script).toContain(`companion-${input.bundleSha256}.mjs`);
    expect(script).toContain('"$NODE" "$BUNDLE" setup');
  });

  test.each([
    "https://localhost:5184",
    "http://attacker.example",
    "http://localhost@attacker.example",
    "http://localhost:5184/path",
    "http://localhost:5184/?code=injected",
    "http://localhost:5184/#fragment",
    "http://local\nhost:5184",
    "file:///tmp/runtime",
  ])(
    "rejects unsafe or unsupported origin %s before generating a download",
    async (url) => {
      await expect(
        renderCompanionInstaller({ ...input, url }),
      ).rejects.toBeInstanceOf(InstallerInputError);
    },
  );

  test.each([
    "http://localhost:5184",
    "http://127.0.0.1:5184",
    "http://[::1]:5184",
  ])("accepts explicit loopback origin %s", async (url) => {
    expect(
      (await renderCompanionInstaller({ ...input, url })).filename,
    ).toMatch(/\.sh$/u);
  });

  test.each([
    { code: "x\nInjected-Command" },
    { code: "x'$(anything)" },
    { bundleSha256: "sha;command" },
    { expiresAt: "not-a-date" },
  ])("rejects malformed setup metadata %j", async (change) => {
    await expect(
      renderCompanionInstaller({ ...input, ...change }),
    ).rejects.toBeInstanceOf(InstallerInputError);
  });

  test("all supported Node archives have separate pinned SHA256 values", () => {
    expect(Object.keys(COMPANION_NODE_DISTRIBUTIONS)).toEqual([
      "win-x64",
      "win-arm64",
      "darwin-x64",
      "darwin-arm64",
    ]);
    const hashes = Object.values(COMPANION_NODE_DISTRIBUTIONS).map(
      (distribution) => distribution.sha256,
    );
    expect(new Set(hashes).size).toBe(4);
    for (const hash of hashes) expect(hash).toMatch(/^[a-f0-9]{64}$/u);
  });
});
