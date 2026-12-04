import { afterEach, expect, test, vi } from "vitest";
import { createUnifiedPhoneInvitation } from "../socket-connection/phone-pairing.js";
import { authorityTestBinding, pairFixture, remoteAuthorityFixture, verifiedRuntimePayload } from "./support/remote-authority-fixture.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
async function fixture() {
  const f = await remoteAuthorityFixture(); cleanup.push(f.cleanup);
  const weak = { type: "abot-pairing" as const, version: 1 as const, serverUrl: authorityTestBinding.serverOrigin,
    pairingId: "a".repeat(32), code: "123456", expiresAt: Date.now() + 120_000 };
  const mint = vi.fn(async () => weak);
  let current = true;
  const create = (revision = 0) => createUnifiedPhoneInvitation({ authority: f.authority,
    binding: authorityTestBinding, expectedRevision: revision, mint, isCurrentConnection: () => current });
  return { ...f, weak, mint, create, disconnect() { current = false; } };
}

test("one local QR binds the scoped relay grant and Runtime pin without sending the strong secret to Socket", async () => {
  const f = await fixture();
  const invitation = await f.create();
  expect(invitation).toMatchObject({ ...f.weak, version: 2, runtimeAuthority: {
    kind: "abot.runtime.authority", v: 1, ...authorityTestBinding } });
  expect(invitation.expiresAt).toBe(Math.min(f.weak.expiresAt, invitation.runtimeAuthority.expiresAt));
  expect(f.mint.mock.calls).toEqual([[]]);
  const phone = pairFixture(invitation.runtimeAuthority);
  const response = await f.authority.pair(phone.frame, authorityTestBinding);
  expect(verifiedRuntimePayload(response, invitation.runtimeAuthority.computerPublicKey))
    .toMatchObject({ kind: "paired", ok: true, phoneKeyId: phone.phone.phoneKeyId });
  await expect(f.authority.pair(phone.frame, authorityTestBinding)).resolves.toEqual(response);
  const status = await f.authority.status();
  await expect(f.create(status.revision)).rejects.toThrow("remote_authority_already_paired");
  expect(f.mint).toHaveBeenCalledOnce();
  expect(await f.make().status()).toEqual(status);
  const revoked = await f.authority.revoke(status.revision);
  expect((await f.create(revoked.revision)).runtimeAuthority.computerId).toBe(invitation.runtimeAuthority.computerId);
});

test("weak failure, wrong origin and stale local revisions do not create a strong invitation", async () => {
  const f = await fixture();
  f.mint.mockRejectedValueOnce(new Error("socket_pairing_outcome_unknown"));
  await expect(f.create()).rejects.toThrow("socket_pairing_outcome_unknown");
  expect(await f.authority.status()).toMatchObject({ revision: 0, computerId: null, invitationExpiresAt: null });
  f.mint.mockResolvedValueOnce({ ...f.weak, serverUrl: "https://attacker.example" });
  await expect(f.create()).rejects.toThrow("socket_pairing_invalid_response");
  await expect(f.create(10)).rejects.toThrow("remote_authority_revision_conflict");
  expect(f.mint).toHaveBeenCalledTimes(2);
  expect(await f.authority.status()).toMatchObject({ revision: 0, computerId: null });
});

test("disconnect while minting cannot publish a QR or mutate strong authority", async () => {
  const f = await fixture();
  f.mint.mockImplementationOnce(async () => { f.disconnect(); return f.weak; });
  await expect(f.create()).rejects.toThrow("socket_pairing_outcome_unknown");
  expect(await f.authority.status()).toMatchObject({ revision: 0, invitationExpiresAt: null });
});

test("shutdown during the atomic local invitation write does not deliver stale QR credentials", async () => {
  const f = await fixture();
  const invite = f.authority.invite.bind(f.authority);
  vi.spyOn(f.authority, "invite").mockImplementationOnce(async (...args) => {
    const result = await invite(...args);
    f.disconnect();
    return result;
  });
  await expect(f.create()).rejects.toThrow("socket_pairing_outcome_unknown");
  expect(await f.authority.status()).toMatchObject({ state: "unpaired", revision: 1 });
  // The private persisted invitation is bounded and can be replaced after refreshing the revision.
  expect((await f.authority.status()).invitationExpiresAt).toEqual(expect.any(Number));
});

test("a concurrent completed enrollment wins over an in-flight weak mint", async () => {
  const f = await fixture();
  const old = await f.authority.invite(authorityTestBinding, 0);
  const phone = pairFixture(old);
  f.mint.mockImplementationOnce(async () => {
    await f.authority.pair(phone.frame, authorityTestBinding);
    return f.weak;
  });
  await expect(f.create(1)).rejects.toThrow("remote_authority_revision_conflict");
  expect(await f.authority.status()).toMatchObject({ state: "paired", phoneKeyId: phone.phone.phoneKeyId });
});

test("replacing an unconsumed local invitation invalidates the older strong proof", async () => {
  const f = await fixture();
  const first = await f.create();
  const second = await f.create(1);
  await expect(f.authority.pair(pairFixture(first.runtimeAuthority).frame, authorityTestBinding))
    .rejects.toThrow("remote_authority_pairing_invalid");
  await expect(f.authority.pair(pairFixture(second.runtimeAuthority).frame, authorityTestBinding)).resolves.toMatchObject({ type: "authority.frame" });
});
