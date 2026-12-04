import { createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { authorityKeyId, authorityPublicKey, createComputerIdentity, signAuthorityFrame,
  verifyAuthoritySignature, verifyPairingProof } from "../../bridge/remote-authority/cryptography.js";
import { normalizeAuthorityBinding, readAuthorityEnvelope } from "../../bridge/remote-authority/input.js";
import { phoneFixture } from "./support/remote-authority-fixture.js";

it("matches the shared native-client P-256 DER, UTF-8 and HMAC vector", async () => {
  const vector = JSON.parse(await readFile(new URL("./fixtures/remote-authority-v1.json", import.meta.url), "utf8"));
  expect(authorityKeyId(vector.publicKey)).toBe(vector.keyId);
  expect(verifyAuthoritySignature(vector.payload, vector.signature, vector.publicKey)).toBe(true);
  expect(verifyPairingProof(vector.payload, vector.proof, vector.secret)).toBe(true);
  expect(verifyAuthoritySignature(vector.payload + " ", vector.signature, vector.publicKey)).toBe(false);
  expect(verifyPairingProof(vector.payload + " ", vector.proof, vector.secret)).toBe(false);
});

it("domain-separates Runtime signatures and emits standard independently verifiable DER", () => {
  const computer = createComputerIdentity();
  const frame = signAuthorityFrame(computer.computerPrivateKey, { channelId: "test", text: "שלום" });
  const key = createPublicKey(computer.computerPrivateKey);
  const signature = Buffer.from(frame.signature, "base64url");
  expect(verify("sha256", Buffer.from("ABOT-REMOTE-AUTHORITY-V1\n" + frame.payload), key, signature)).toBe(true);
  expect(verify("sha256", Buffer.from(frame.payload), key, signature)).toBe(false);
  expect(authorityPublicKey(computer.computerPublicKey).asymmetricKeyType).toBe("ec");
  expect(computer.computerId).toBe(authorityKeyId(computer.computerPublicKey));
});

it("rejects noncanonical key encoding, invalid curve points and ill-formed signed UTF-8", () => {
  const phone = phoneFixture();
  expect(() => authorityPublicKey(phone.phonePublicKey + "=")).toThrow();
  expect(() => authorityPublicKey(Buffer.alloc(65, 4).toString("base64url"))).toThrow();
  expect(() => authorityPublicKey("A".repeat(87))).toThrow();
  const valid = phone.envelope("authority.command", { channelId: "test" });
  expect(() => readAuthorityEnvelope({ ...valid, payload: "\ud800" }, "authority.command")).toThrow();
  expect(() => readAuthorityEnvelope({ ...valid, unexpected: true }, "authority.command")).toThrow();
  expect(() => readAuthorityEnvelope({ ...valid, signature: "a".repeat(101) }, "authority.command")).toThrow();
});

it("preserves existing literal loopback transport support and rejects public plaintext bindings", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    expect(normalizeAuthorityBinding({ runtimeId: "fixture", serverOrigin: `ws://${host}:1234` }))
      .toEqual({ runtimeId: "fixture", serverOrigin: `http://${host}:1234` });
  }
  for (const origin of ["http://example.test", "ws://example.test", "http://localhost.example.test", "https://user@example.test", "https://example.test/path"]) {
    expect(() => normalizeAuthorityBinding({ runtimeId: "fixture", serverOrigin: origin })).toThrow();
  }
});
