import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { planNpmAcquisition } from "../command-sandbox/npm/acquisition-plan.js";
import { prepareSandboxNpmDependencies } from "../command-sandbox/npm/prepare.js";
import { inertTarball, lockBytes, registryEntry, replyWith, rootManifest, tarballUrl } from "./support/sandbox-npm-fixture.js";

let stagingParent: string;
beforeEach(async () => { stagingParent = await mkdtemp(join(tmpdir(), "abot-npm-test-")); });
afterEach(async () => { await rm(stagingParent, { recursive: true, force: true }); });

test.each([
  ["another origin", { resolved: "https://example.invalid/pkg.tgz" }],
  ["other origin with registry username", { resolved: "https://registry.npmjs.org@other.invalid/pkg.tgz" }],
  ["encoded component", { resolved: tarballUrl.replace("sandbox-fixture", "%73andbox-fixture") }],
  ["query parameters", { resolved: tarballUrl + "?key=fixture" }],
  ["link", { link: true }],
  ["weak digest", { integrity: "sha1-0123" }],
  ["missing digest", { integrity: undefined }],
  ["alias", { name: "other" }],
  ["workspace dependency", { optionalDependencies: { other: "workspace:*" } }],
  ["local dependency", { peerDependencies: { other: "file:other" } }],
  ["bare local tarball", { dependencies: { other: "asset.tar.gz" } }],
  ["escaping workspace", { workspaces: ["../other"] }],
  ["hosted git dependency", { dependencies: { other: "org/project" } }],
  ["bin traversal", { bin: { other: "../other" } }],
] as const)("rejects %s before requesting any tarballs", async (_label, fields) => {
  const path = "node_modules/sandbox-fixture/node_modules/sandbox-fixture";
  const input = lockBytes({ [path]: { ...registryEntry(), ...fields } });
  const openTarball = vi.fn(async () => replyWith());
  await expect(prepareSandboxNpmDependencies(input, { stagingParent, openTarball })).rejects.toThrow();
  expect(openTarball).not.toHaveBeenCalled();
  expect(await readdir(stagingParent)).toEqual([]);
});

test("requires bounded v3 registry inputs and portable install paths", () => {
  expect(() => planNpmAcquisition(Buffer.from('{"lockfileVersion":2}'))).toThrow("lock_version");
  expect(() => planNpmAcquisition(Buffer.alloc(4 * 1024 * 1024 + 1))).toThrow("lock_size");
  const tooMany = Object.fromEntries(Array.from({ length: 1501 }, (_, i) => ["node_modules/p" + i, {}]));
  expect(() => planNpmAcquisition(lockBytes(tooMany))).toThrow("package_limit");
  expect(() => planNpmAcquisition(lockBytes({ "node_modules/../other": registryEntry() }))).toThrow();
  expect(() => planNpmAcquisition(lockBytes({}, {
    ...rootManifest(), dependencies: { "sandbox-fixture": "https://example.invalid/archive.tgz" },
  }))).toThrow("dependency_spec");
});

test("acquires a scoped optional transitive entry and nested duplicates from exact registry tarballs", async () => {
  const scopedUrl = "https://registry.npmjs.org/@fixture/other/-/other-1.0.0.tgz";
  const otherTarball = Buffer.from("additional synthetic archive bytes");
  const { createHash } = await import("node:crypto");
  const otherIntegrity = "sha512-" + createHash("sha512").update(otherTarball).digest("base64");
  const input = lockBytes({
    "node_modules/sandbox-fixture": { ...registryEntry(), optionalDependencies: { "@fixture/other": "^1" } },
    "node_modules/sandbox-fixture/node_modules/@fixture/other": {
      version: "1.0.0", integrity: otherIntegrity, resolved: scopedUrl, optional: true, cpu: ["arm64"],
    },
    "node_modules/@fixture/other": { version: "1.0.0", integrity: otherIntegrity, resolved: scopedUrl },
  });
  const openTarball = vi.fn(async (url: string) => replyWith(url === scopedUrl ? otherTarball : inertTarball));
  const prepared = await prepareSandboxNpmDependencies(input, { stagingParent, openTarball });
  expect(openTarball.mock.calls.map(([url]) => url)).toEqual([tarballUrl, scopedUrl]);
  const saved = JSON.parse(await readFile(prepared.lockfilePath, "utf8"));
  expect(saved.packages["node_modules/sandbox-fixture/node_modules/@fixture/other"]).toMatchObject({
    optional: true, cpu: ["arm64"], integrity: otherIntegrity, resolved: expect.stringMatching(/^file:\.abot-npm-tarballs\//u),
  });
  expect(await readdir(prepared.tarballsDirectory)).toHaveLength(2);
  await prepared.dispose();
  expect(await readdir(stagingParent)).toEqual([]);
});

test("discards partial downloads on cancellation, bad digests, redirects and excessive length", async () => {
  const signal = new AbortController();
  for (const openTarball of [
    async () => replyWith(Buffer.from("tampered bytes")),
    async () => ({ ...replyWith(), status: 302 }),
    async () => ({ ...replyWith(), length: String(32 * 1024 * 1024 + 1) }),
    async () => { signal.abort(); return replyWith(); },
  ]) {
    await expect(prepareSandboxNpmDependencies(lockBytes(), {
      stagingParent, openTarball, signal: signal.signal,
    })).rejects.toThrow();
    expect(await readdir(stagingParent)).toEqual([]);
  }
});
