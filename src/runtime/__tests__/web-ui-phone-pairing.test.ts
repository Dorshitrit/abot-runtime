import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser module is exercised through its DOM contract.
import { createPhoneAuthorityPanel } from "../../web-ui/app/components/socket-connection/phone-authority.js";
import { createHomeWidgetsHarness } from "./support/home-widgets-harness.js";
import type { RemoteAuthorityStatus } from "../../bridge/remote-authority/index.js";

afterEach(() => vi.useRealTimers());
async function settle() { for (let i = 0; i < 16; i++) await Promise.resolve(); }
function fixture() {
  vi.useFakeTimers();
  const h = createHomeWidgetsHarness();
  const parent = h.createElement("div"); h.root.append(parent);
  let current = true;
  const authority: Pick<RemoteAuthorityStatus, "state" | "revision" | "phoneKeyId" | "deviceName"> =
    { state: "unpaired", revision: 0, phoneKeyId: null, deviceName: null };
  const invitation = { type: "abot-pairing", version: 2, serverUrl: "https://relay.example",
    pairingId: "a".repeat(32), code: "123456", expiresAt: Date.now() + 10_000,
    runtimeAuthority: { pairingSecret: "private-strong-fixture" } };
  const response = { invitation, payload: JSON.stringify(invitation), qrDataUrl: "data:image/svg+xml;base64,PHN2Zy8+" };
  const read = vi.fn(async () => ({ authority }));
  const change = vi.fn(async () => response as Record<string, unknown>);
  const panel = createPhoneAuthorityPanel({ documentRoot: h.documentRoot, parent,
    client: { getSocketPhoneAuthority: read, changeSocketPhoneAuthority: change }, isCurrent: () => current });
  const session = { environment: "prod", status: { revision: 1 } };
  const field = (name: string) => parent.querySelector(`[data-phone="${name}"]`)!;
  const image = field("qr");
  Object.defineProperty(image, "src", { get: () => image.getAttribute("src"), set: value => image.setAttribute("src", value) });
  return { parent, panel, session, field, read, change, response,
    show: async () => { panel.show(session); await settle(); },
    invite: async () => { field("invite").dispatch("click"); await settle(); },
    retire: () => { current = false; panel.clear(); } };
}

test("shows one combined code and clears it automatically when signed pairing completes", async () => {
  const f = fixture(); await f.show(); await f.invite();
  expect(f.change).toHaveBeenCalledExactlyOnceWith("invite", 0, "prod");
  expect(JSON.parse(f.field("payload").value)).toEqual(f.response.invitation);
  expect(f.field("invitation").hidden).toBe(false);
  expect(f.parent.querySelectorAll("img")).toHaveLength(1);
  f.read.mockResolvedValueOnce({ authority: { state: "paired", revision: 2, phoneKeyId: "phone-key", deviceName: "Phone" } });
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.field("invitation").hidden).toBe(true);
  expect(f.field("payload").value).toBe("");
  expect(f.field("qr").getAttribute("src")).toBeNull();
  expect(f.field("revoke").hidden).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  f.retire();
});

test("expiry removes both credentials and all invitation polling", async () => {
  const f = fixture(); await f.show(); await f.invite();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.field("payload").value).toBe("");
  expect(f.field("qr").getAttribute("src")).toBeNull();
  const calls = f.read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.read).toHaveBeenCalledTimes(calls);
  expect(vi.getTimerCount()).toBe(0);
  f.retire();
});

test("closing or switching environments cannot restore a delayed invitation", async () => {
  const f = fixture(); await f.show();
  let finish!: (value: Record<string, unknown>) => void;
  f.change.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await f.invite();
  f.retire(); finish(f.response); await settle();
  expect(f.field("payload").value).toBe("");
  expect(f.field("invitation").hidden).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("a changed Socket binding clears the old QR before refreshing its authority", async () => {
  const f = fixture(); await f.show(); await f.invite();
  f.session.status.revision++;
  f.panel.show(f.session);
  expect(f.field("payload").value).toBe("");
  expect(f.field("qr").getAttribute("src")).toBeNull();
  await settle();
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  f.retire();
});

test("compatible-version errors provide update guidance without rendering raw diagnostics", async () => {
  const f = fixture(); await f.show();
  f.change.mockRejectedValueOnce({ code: "socket_pairing_unsupported", message: "private-server-diagnostic" });
  await f.invite();
  expect(f.field("status").textContent).toContain("Update");
  expect(f.parent.textContent).not.toContain("private-server-diagnostic");
  expect(f.field("payload").value).toBe("");
  f.retire();
});
