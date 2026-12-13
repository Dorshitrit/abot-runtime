import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginConnect, completeConnect, disconnect, inspectConnection } from "../account/connection.cjs";
import { AccountMessage } from "../account/messages.cjs";
import type { authorizeGmail } from "../account/oauth.cjs";
import { createGmailHomeService } from "../source/home-service.js";

const desktop = { installed: { client_id: "sample.apps.googleusercontent.com", client_secret: "sample-secret" } };
const grant = { clientId: desktop.installed.client_id, clientSecret: desktop.installed.client_secret, refreshToken: "sample-refresh" };
const googleUrl = "https://accounts.google.com/o/oauth2/v2/auth?state=example";
let root: string;
let service: ReturnType<typeof createGmailHomeService>;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gmail-home-")); });
afterEach(() => { service?.dispose(); rmSync(root, { recursive:true, force:true }); });
if (process.platform === "win32") vi.setConfig({ testTimeout: 30_000 });
// A status read on Windows waits for native file and directory ACL checks.
const statusWait = process.platform === "win32" ? { timeout: 15_000, interval: 200 } : undefined;

function fakeConsent() {
  let approve!: () => void;
  let deny!: () => void;
  const authorize: typeof authorizeGmail = (_client, { signal, showAuthorization }) => {
    showAuthorization(googleUrl);
    return new Promise((resolve, reject) => {
      approve = () => resolve(grant);
      deny = () => reject(new AccountMessage("Google declined this connection."));
      signal.addEventListener("abort", () => reject(new Error("do not expose this provider response")), { once:true });
    });
  };
  service = createGmailHomeService(root, {authorize});
  return { approve: () => approve(), deny: () => deny() };
}

it("accepts only the user's Desktop client and stores approval before reporting connected", async () => {
  const consent = fakeConsent();
  await expect(service.connect({ web: desktop.installed })).rejects.toMatchObject({ httpStatus:400 });
  const start = await service.connect(desktop);
  expect(start.authorizationUrl).toBe(googleUrl);
  expect(await service.status()).toMatchObject({ connected:false, phase:"pending" });
  expect(await service.status()).not.toHaveProperty("attemptId");
  await expect(service.connect(desktop)).rejects.toMatchObject({ httpStatus:409 });
  consent.approve();
  await vi.waitFor(async () => expect(await service.attempt(start.attemptId)).toMatchObject({ connected:true, phase:"idle" }), statusWait);
  const status = await service.status();
  expect(JSON.stringify(status)).not.toContain(grant.refreshToken);
  expect(JSON.stringify(status)).not.toContain(grant.clientSecret);
  service.dispose();
  expect(await inspectConnection(root)).toMatchObject({ connected:true });
});

it("decline and scoped cancellation cannot disconnect a previous account or affect a replacement attempt", async () => {
  await completeConnect(root, await beginConnect(root), grant);
  const consent = fakeConsent();
  const first = await service.connect(desktop);
  consent.deny();
  await vi.waitFor(async () => expect(await service.attempt(first.attemptId)).toMatchObject({ connected:true, phase:"failed" }), statusWait);
  const second = await service.connect(desktop);
  await expect(service.cancel(first.attemptId)).rejects.toMatchObject({ httpStatus:409 });
  await expect(service.attempt(first.attemptId)).rejects.toMatchObject({ httpStatus:409 });
  await service.cancel(second.attemptId);
  expect(await service.status()).toMatchObject({ connected:true, phase:"idle" });
  consent.approve();
  expect(await inspectConnection(root)).toMatchObject({ connected:true });
});

it("CLI disconnect invalidates a pending browser approval; stale disconnect cannot revoke the replacement", async () => {
  const consent = fakeConsent();
  const start = await service.connect(desktop);
  await disconnect(root);
  consent.approve();
  await vi.waitFor(async () => expect(await service.attempt(start.attemptId)).toMatchObject({ connected:false, phase:"failed" }), statusWait);
  await completeConnect(root, await beginConnect(root), grant);
  await expect(service.disconnect(start.attemptId)).rejects.toMatchObject({ httpStatus:409 });
  expect(await inspectConnection(root)).toMatchObject({ connected:true });
});

it("aborts an ongoing Home read at disconnect and withholds its result", async () => {
  await completeConnect(root, await beginConnect(root), grant);
  const account = await inspectConnection(root);
  if (!account.connected) throw new Error("expected fixture grant");
  let dispatched!: () => void;
  const readStarted = new Promise<void>(resolve => { dispatched = resolve; });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({access_token:"sample-token",token_type:"Bearer"}))
    .mockImplementationOnce(async (_url, init) => {
      dispatched();
      return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("late private response"))));
    });
  service = createGmailHomeService(root, {fetchImpl});
  const read = service.inbox(account.identity);
  const rejected = expect(read).rejects.toMatchObject({ httpStatus:409 });
  await readStarted;
  await service.disconnect(account.identity);
  await rejected;
  expect(await service.status()).toMatchObject({ connected:false });
});
