import type { IncomingMessage } from "node:http";
import { describe, expect, test } from "vitest";
import { isLocalRuntimeManagementRequest } from "./local-management-request-authority.js";

function request(headers: Record<string, string> = {}, socket: Record<string, unknown> = {}) {
  return {
    headers: { host: "127.0.0.1:5196", ...headers },
    rawHeaders: ["Host", headers.host ?? "127.0.0.1:5196"],
    socket: { localAddress: "172.17.0.2", remoteAddress: "172.17.0.1", localPort: 5177, ...socket },
  } as unknown as IncomingMessage;
}

describe("local Runtime management authority", () => {
  test("allows a listener-trusted Docker bridge with distinct published and listener ports", () => {
    const published = request({ origin: "http://127.0.0.1:5196", "sec-fetch-site": "same-origin" });
    expect(isLocalRuntimeManagementRequest(published, true)).toBe(true);
    expect(isLocalRuntimeManagementRequest(published, false)).toBe(false);
    expect(isLocalRuntimeManagementRequest(published)).toBe(false);
  });

  test.each([
    ["http", "127.0.0.1", "127.0.0.1"], ["https", "127.0.0.1", "127.0.0.1"],
    ["http", "::1", "[::1]"], ["https", "::1", "[::1]"],
  ])("retains direct native %s loopback %s without publication trust", (scheme, address, hostname) => {
    const host = hostname + ":5196";
    const native = request({ host, origin: scheme + "://" + host },
      { localAddress: address, remoteAddress: address, localPort: 5196, encrypted: scheme === "https" });
    expect(isLocalRuntimeManagementRequest(native)).toBe(true);
    expect(isLocalRuntimeManagementRequest(native, false)).toBe(true);
  });

  test.each<Record<string, string>>([
    { origin: "https://outside.invalid" },
    { origin: "http://127.0.0.1:5177" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { host: "outside.invalid:5196" },
    { host: "172.17.0.2:5177" },
    { host: "outside.invalid:5196", "x-forwarded-host": "127.0.0.1:5196", "x-forwarded-for": "127.0.0.1" },
  ])("rejects unsafe published management authority %j", headers => {
    expect(isLocalRuntimeManagementRequest(request(headers), true)).toBe(false);
  });

  test("proxy headers cannot grant publication trust", () => {
    const proxied = request({ "x-forwarded-host": "127.0.0.1:5196", "x-forwarded-for": "127.0.0.1",
      forwarded: "for=127.0.0.1;host=127.0.0.1:5196;proto=http" });
    expect(isLocalRuntimeManagementRequest(proxied)).toBe(false);
  });

  test("rejects missing or duplicate Host headers for publication", () => {
    const missing = request();
    missing.rawHeaders = [];
    expect(isLocalRuntimeManagementRequest(missing, true)).toBe(false);
    const duplicate = request();
    duplicate.rawHeaders.push("Host", "127.0.0.1:9999");
    expect(isLocalRuntimeManagementRequest(duplicate, true)).toBe(false);
  });

  test("rejects TLS publication even with a matching secure origin", () => {
    expect(isLocalRuntimeManagementRequest(request({ origin: "https://127.0.0.1:5196" },
      { encrypted: true }), true)).toBe(false);
  });
});
