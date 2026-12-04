import { createHash } from "node:crypto";
import type { NpmRegistryResponse } from "../../command-sandbox/npm/registry-transport.js";

// gzip-compressed USTAR containing only package/package.json and package/message.txt.
export const inertTarball = Buffer.from(
  "H4sIAAAAAAAC/+3TTQuCMACH8Z37FLJz6SbqoW+zaoWFL7gZQvTdmyUEnkOont/lP7bDTk9r9hdzskn72vjsmlp8mAqKLHtuMF+l8ux9Hu+1LtJcREosoHfedOF78Z9usjaVlVvpTH3YNcPmWA6+76xcy6vtXNnU4U3HKlbyLvBzpu6Tyjo39u8HLxbvX+fz/vNU0/8Spuwjb51fkQMAAAAAAAAAAAAAAMDXeQDA9DjbACgAAA==",
  "base64",
);
export const tarballIntegrity = "sha512-" + createHash("sha512").update(inertTarball).digest("base64");
export const tarballUrl = "https://registry.npmjs.org/sandbox-fixture/-/sandbox-fixture-1.0.0.tgz";

export function rootManifest() {
  return { name: "fixture-consumer", version: "1.0.0", dependencies: { "sandbox-fixture": "^1.0.0" } };
}

export function registryEntry() {
  return { version: "1.0.0", resolved: tarballUrl, integrity: tarballIntegrity };
}

export function lockBytes(overrides: Record<string, unknown> = {}, root = rootManifest()) {
  return Buffer.from(JSON.stringify({
    lockfileVersion: 3,
    packages: { "": root, "node_modules/sandbox-fixture": registryEntry(), ...overrides },
  }));
}

export function replyWith(body = inertTarball): NpmRegistryResponse {
  return {
    status: 200, length: String(body.length),
    body: (async function* () { yield body; })(), close() {},
  };
}
