import { chmod, lstat, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { authorityTestBinding as binding, pairFixture, phoneFixture, remoteAuthorityFixture, verifiedRuntimePayload } from "./support/remote-authority-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() { const f = await remoteAuthorityFixture(); cleanups.push(f.cleanup); return f; }

it("initializes identity only through local invitation and persists one phone across reload", async () => {
  const f = await fixture();
  expect(await f.authority.status()).toMatchObject({ state: "unpaired", revision: 0, computerId: null });
  expect(await readdir(f.directory)).toEqual([]);
  await expect(f.authority.hello({ type: "authority.hello", channelId: "remote", computerId: "fake", phoneKeyId: "fake" }, binding, "socket")).rejects.toThrow("remote_authority_unpaired");
  expect(await readdir(f.directory)).toEqual([]);
  const { invitation, phone, frame } = await f.pair();
  const status = await f.make().status();
  expect(status).toMatchObject({ state: "paired", revision: 2, computerId: invitation.computerId,
    phoneKeyId: phone.phoneKeyId, deviceName: "Dor’s phone", invitationExpiresAt: null });
  const retried = await f.make().pair(frame, binding);
  expect(verifiedRuntimePayload(retried, invitation.computerPublicKey)).toMatchObject({ kind: "paired", ok: true, authorityRevision: 2, phoneKeyId: phone.phoneKeyId });
  expect((await f.make().status()).revision).toBe(2);
  const stored = await readFile(join(f.directory, "remote-authority", "identity.json"), "utf8");
  expect(stored).not.toContain(invitation.pairingSecret);
  if (process.platform !== "win32") expect((await lstat(join(f.directory, "remote-authority", "identity.json"))).mode & 0o077).toBe(0);
  await expect(f.authority.invite(binding)).rejects.toThrow("remote_authority_already_paired");
});

it("rejects a relay substitution, wrong proof, wrong origin and expired invitation", async () => {
  const f = await fixture();
  const invitation = await f.authority.invite(binding, 0);
  const good = pairFixture(invitation);
  const attacker = pairFixture(invitation, phoneFixture());
  await expect(f.authority.pair({ ...attacker.frame, proof: good.frame.proof }, binding)).rejects.toThrow("remote_authority_pairing_invalid");
  await expect(f.authority.pair({ ...good.frame, proof: "A".repeat(43) }, binding)).rejects.toThrow("remote_authority_pairing_invalid");
  await expect(f.authority.pair(good.frame, { ...binding, serverOrigin: "https://other.example.test" })).rejects.toThrow("remote_authority_pairing_invalid");
  expect((await f.authority.status()).phoneKeyId).toBeNull();
  f.advance(5 * 60_000);
  await expect(f.authority.pair(good.frame, binding)).rejects.toThrow("remote_authority_pairing_invalid");
});

it("atomically accepts only one phone and requires explicit local revocation before replacement", async () => {
  const f = await fixture();
  const invitation = await f.authority.invite(binding);
  const a = pairFixture(invitation), b = pairFixture(invitation);
  const outcomes = await Promise.allSettled([f.authority.pair(a.frame, binding), f.make().pair(b.frame, binding)]);
  expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const before = await f.authority.status();
  await expect(f.make().revoke(before.revision - 1)).rejects.toThrow("remote_authority_revision_conflict");
  const revoked = await f.make().revoke(before.revision);
  expect(revoked).toMatchObject({ state: "unpaired", computerId: before.computerId, phoneKeyId: null });
  await expect(f.authority.pair(a.frame, binding)).rejects.toThrow("remote_authority_pairing_invalid");
  await expect(f.authority.pair(b.frame, binding)).rejects.toThrow("remote_authority_pairing_invalid");
  const replacement = await f.authority.invite(binding, revoked.revision);
  expect(replacement.computerPublicKey).toBe(invitation.computerPublicKey);
  expect(replacement.pairingSecret).not.toBe(invitation.pairingSecret);
  const newPhone = pairFixture(replacement);
  await f.authority.pair(newPhone.frame, binding);
  expect((await f.make().status()).phoneKeyId).toBe(newPhone.phone.phoneKeyId);
});

it("replaces only a pending invitation and fences obsolete expected revisions", async () => {
  const f = await fixture();
  const first = await f.authority.invite(binding, 0);
  await expect(f.authority.invite(binding, 0)).rejects.toThrow("remote_authority_revision_conflict");
  const second = await f.authority.invite(binding, 1);
  await expect(f.authority.pair(pairFixture(first).frame, binding)).rejects.toThrow("remote_authority_pairing_invalid");
  await f.authority.pair(pairFixture(second).frame, binding);
});

it("fails closed on corrupted or non-private persisted identity without replacing it", async () => {
  const f = await fixture();
  await f.pair();
  const path = join(f.directory, "remote-authority", "identity.json");
  const contents = await readFile(path, "utf8");
  await writeFile(path, "{broken", { mode: 0o600 });
  await expect(f.make().status()).rejects.toThrow("remote_authority_store_unavailable");
  await expect(f.make().invite(binding)).rejects.toThrow("remote_authority_store_unavailable");
  expect(await readFile(path, "utf8")).toBe("{broken");
  await writeFile(path, contents, { mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(path, 0o644);
    await expect(f.make().status()).rejects.toThrow("remote_authority_store_unavailable");
  }
});

it.skipIf(process.platform === "win32")("rejects identity symlinks without reading or overwriting their target", async () => {
  const f = await fixture();
  await f.pair();
  const path = join(f.directory, "remote-authority", "identity.json");
  const outside = join(f.directory, "unrelated.json");
  await writeFile(outside, "unrelated", { mode: 0o600 });
  await unlink(path);
  await symlink(outside, path);
  await expect(f.make().status()).rejects.toThrow("remote_authority_store_unavailable");
  await expect(f.make().invite(binding)).rejects.toThrow("remote_authority_store_unavailable");
  expect(await readFile(outside, "utf8")).toBe("unrelated");
});
