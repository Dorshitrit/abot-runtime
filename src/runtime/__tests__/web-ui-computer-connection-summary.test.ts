import { expect, test } from "vitest";
// @ts-expect-error Browser presentation module has no declaration surface.
import { computerConnectionCardSummary } from "../../web-ui/app/components/system-host/home-connection-summary.js";

const connected = {
  snapshot: {
    paired: true, connected: true, hostId: "fixture-mac", connectionId: "fixture-connection",
    identity: { name: "Fixture Mac", os: "macos", user: "fixture" },
    readiness: { ready: true, route: "companion", platforms: [] },
    capabilities: ["macos_permission_preflight_v1"],
  },
};

test("a connected badge describes connection readiness without claiming permission grants", () => {
  const result = computerConnectionCardSummary(connected, true);
  expect(result.status).toBe("Connected");
  expect(result.tone).toBe("success");
  expect(result.detail).toBe("Fixture Mac · macOS · fixture");
});

test("an action failure remains visible even when the connection is ready", () => {
  const result = computerConnectionCardSummary({ ...connected, actionError: "Reconnect the companion." }, true);
  expect(result.status).toBe("Needs attention");
  expect(result.tone).toBe("attention");
  expect(result.detail).toBe("Reconnect the companion.");
});

test("a failed refresh does not retain a successful badge from the previous snapshot", () => {
  const result = computerConnectionCardSummary({ ...connected, statusUnavailable: true }, true);
  expect(result.status).toBe("Status unavailable");
  expect(result.tone).toBe("attention");
  expect(result.detail).toContain("could not be checked");
});

test("checking and unsupported backends do not render as successful connections", () => {
  expect(computerConnectionCardSummary({ ...connected, busy: true }, true)).toMatchObject({ status: "Checking", tone: "neutral" });
  expect(computerConnectionCardSummary(connected, false)).toMatchObject({ status: "Unavailable", tone: "neutral" });
});

test("the compact direct access hint follows the current native owner and yields to feedback", () => {
  const owner = { scope: "native_runtime", environmentId: "dev", ownerId: "test-mac" };
  const snapshot = { readiness: { ready: false, directAccessReady: true }, nativePermissions: { ...owner, available: true } };
  const current = { ...owner, permissions: { screenRecording: "granted", accessibility: "granted" } };
  const stale = { ...current, ownerId: "previous-mac" };
  expect(computerConnectionCardSummary({ snapshot, nativeMacPermissions: stale }, true)).toMatchObject({
    status: "Direct access", hint: "Not checked", detail: "SYSTEM · not checked", tone: "neutral",
  });
  const checked = computerConnectionCardSummary({ snapshot, nativeMacPermissions: current }, true);
  expect(checked.detail).toBe("SYSTEM · granted");
  expect(checked.hint).toBeUndefined();
  const interrupted = computerConnectionCardSummary({ snapshot, actionError: "Check failed." }, true);
  expect(interrupted).toMatchObject({ detail: "Check failed.", tone: "attention" });
  expect(interrupted.hint).toBeUndefined();
  expect(computerConnectionCardSummary({ snapshot, busy: true }, true).hint).toBeUndefined();
  expect(computerConnectionCardSummary({ snapshot }, false).hint).toBeUndefined();
});
