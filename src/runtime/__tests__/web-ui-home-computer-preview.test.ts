import { describe, expect, test } from "vitest";
// @ts-expect-error Browser-only module.
import { computerAccessWidgetSummary } from "../../web-ui/app/components/system-host/home-widget-summary.js";

const snapshot = () => ({
  paired: true, connected: true, hostId: "host", connectionId: "connection",
  identity: { os: "macos", name: "Work Mac" },
  capabilities: ["macos_permission_preflight_v1"],
  readiness: { ready: true, route: "companion", platforms: [] },
  nativePermissions: { available: true, scope: "native_runtime", ownerId: "owner", environmentId: "dev" },
});
const permissions = () => ({ screenRecording: "granted", accessibility: "granted" });
const grantedState = () => ({
  snapshot: snapshot(),
  macPermissions: { hostId: "host", connectionId: "connection", permissions: permissions() },
  nativeMacPermissions: { scope: "native_runtime", ownerId: "owner", environmentId: "dev", permissions: permissions() },
});
describe("Home computer access summary", () => {
  test("reports permissions only for the matching host, connection, process and environment", () => {
    const state = grantedState();
    const before = structuredClone(state);
    for (const macPermissions of [
      null,
      { ...state.macPermissions, connectionId: "old" },
      { ...state.macPermissions, hostId: "other" },
    ]) {
      expect(computerAccessWidgetSummary({ ...state, macPermissions }).detail)
        .toBe("SYSTEM · granted · Companion · not checked");
    }
    for (const nativeMacPermissions of [
      null,
      { ...state.nativeMacPermissions, ownerId: "old" },
      { ...state.nativeMacPermissions, environmentId: "prod" },
    ]) {
      expect(computerAccessWidgetSummary({ ...state, nativeMacPermissions }).detail)
        .toBe("SYSTEM · not checked · Companion · granted");
    }
    expect(computerAccessWidgetSummary(state)).toMatchObject({
      title: "Work Mac", detail: "SYSTEM · granted · Companion · granted", status: "Connected", tone: "neutral",
    });
    expect(state).toEqual(before);
  });

  test("distinguishes required permissions from an unavailable native route", () => {
    const state = grantedState();
    const snapshot = { ...state.snapshot, nativePermissions: { ...state.snapshot.nativePermissions, available: false } };
    const macPermissions = { ...state.macPermissions, permissions: { ...permissions(), accessibility: "required" } };
    expect(computerAccessWidgetSummary({ ...state, snapshot, macPermissions })).toMatchObject({
      detail: "SYSTEM · unavailable · Companion · action needed", tone: "attention",
    });
  });

  test("preserves feedback and loading while the computer is connected", () => {
    const state = grantedState();
    for (const key of ["error", "actionError", "macPermissionError", "nativeMacPermissionError", "message"]) {
      expect(computerAccessWidgetSummary({ ...state, [key]: "Check failed" }).detail).toBe("Check failed");
    }
    expect(computerAccessWidgetSummary({ ...state, busy: true })).toMatchObject({ status: "Checking", tone: "neutral" });
  });
});
