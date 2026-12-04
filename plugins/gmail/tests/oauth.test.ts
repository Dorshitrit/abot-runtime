import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test, vi } from "vitest";

const require = createRequire(import.meta.url);
const { authorizeGmail, GMAIL_READ_SCOPE, getGmailAccessToken, readDesktopClient } = require("../account/oauth.cjs");
const { parseCallback } = require("../account/loopback.cjs");
const { chooseDesktopClient, installationRoot } = require("../account/local-setup.cjs");
const { accountErrorMessage } = require("../account/messages.cjs");
const client = { clientId: "111-test.apps.googleusercontent.com", clientSecret: "desktop-test-secret" };
const redirectUri = "http://127.0.0.1:43211";
const signal = new AbortController().signal;
const grant = { access_token: "test-access", refresh_token: "test-refresh", token_type: "Bearer", scope: GMAIL_READ_SCOPE };

function exchange(granted = grant) {
  const close = vi.fn();
  const startCallback = vi.fn(async (_state: string) => ({ redirectUri, code: Promise.resolve("test-code"), close }));
  const showAuthorization = vi.fn((_url: string) => {});
  const fetchImpl = vi.fn(async (_url: string, _options: RequestInit) => Response.json(granted));
  return { dependencies: { signal, startCallback, showAuthorization, fetchImpl }, close };
}

describe("Google Desktop OAuth", () => {
  test("accepts only Desktop credentials, ignores endpoints in the downloaded JSON", () => {
    const installed = { client_id: client.clientId, client_secret: client.clientSecret, token_uri: "https://example.invalid" };
    expect(readDesktopClient({ installed })).toEqual(client);
    expect(readDesktopClient({ installed: { client_id: client.clientId } })).toEqual({ clientId: client.clientId });
    expect(() => readDesktopClient({ web: installed })).toThrow("Desktop app client");
    expect(() => readDesktopClient({ installed: { ...installed, client_id: "invalid" } })).toThrow("Desktop app client");
  });

  test("matches state and PKCE at the same loopback URI and only persists refresh credentials", async () => {
    const { dependencies, close } = exchange();
    await expect(authorizeGmail(client, dependencies)).resolves.toEqual({ ...client, refreshToken: grant.refresh_token });
    const url = new URL(dependencies.showAuthorization.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe(GMAIL_READ_SCOPE);
    expect(url.searchParams.get("resource")).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    expect(url.searchParams.get("include_granted_scopes")).toBe("false");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("state")).toBe(dependencies.startCallback.mock.calls[0]![0]);
    expect(url.searchParams.has("client_secret")).toBe(false);
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    const [tokenUrl, request] = dependencies.fetchImpl.mock.calls[0]!;
    const body = request.body as URLSearchParams;
    expect(tokenUrl).toBe("https://oauth2.googleapis.com/token");
    expect(request.redirect).toBe("error");
    expect(body.get("redirect_uri")).toBe(redirectUri);
    expect(body.get("code")).toBe("test-code");
    expect(body.get("resource")).toBe(url.searchParams.get("resource"));
    expect(body.get("client_secret")).toBe(client.clientSecret);
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(close).toHaveBeenCalledOnce();
  });

  test("refreshes without following HTTP redirects or disclosing the response body on error", async () => {
    const { dependencies } = exchange();
    const stored = { ...client, refreshToken: "saved-refresh" };
    expect(await getGmailAccessToken(stored, signal, dependencies.fetchImpl)).toBe(grant.access_token);
    const [url, request] = dependencies.fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(request.redirect).toBe("error");
    expect((request.body as URLSearchParams).get("refresh_token")).toBe("saved-refresh");
    expect((request.body as URLSearchParams).get("resource")).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    const fetchError = () => Promise.resolve(Response.json({ error: "invalid_grant", error_description: "private" }, {status: 400}));
    await expect(getGmailAccessToken(stored, signal, fetchError)).rejects.toThrow(/^Google authorization has expired or was revoked\. Run Gmail connect again\.$/);
  });

  test.each(["", GMAIL_READ_SCOPE + " https://www.googleapis.com/auth/gmail.send"])("rejects a missing or wider grant at sign-in and refresh", async scope => {
    const { dependencies, close } = exchange({ ...grant, scope });
    await expect(authorizeGmail(client, dependencies)).rejects.toThrow("exactly the read-only");
    expect(close).toHaveBeenCalledOnce();
    await expect(getGmailAccessToken({ ...client, refreshToken: "stored" }, signal, dependencies.fetchImpl)).rejects.toThrow("exactly the read-only");
  });

  test("requires offline credentials before committing a successful sign-in", async () => {
    const { dependencies } = exchange({ ...grant, refresh_token: "" });
    await expect(authorizeGmail(client, dependencies)).rejects.toThrow("offline access");
  });

  test("requires explicit initial scope, accepts omitted refresh scope only with explicit read-only request", async () => {
    const response = () => Promise.resolve(Response.json({ access_token: "token", token_type: "Bearer", refresh_token: "refresh" }));
    const { dependencies } = exchange();
    await expect(authorizeGmail(client, { ...dependencies, fetchImpl: response })).rejects.toThrow("exactly the read-only");
    const fetchImpl = vi.fn(async (_url: string, _request: RequestInit) => response());
    await expect(getGmailAccessToken({ ...client, refreshToken: "saved" }, signal, fetchImpl)).resolves.toBe("token");
    expect((fetchImpl.mock.calls[0]![1].body as URLSearchParams).get("scope")).toBe(GMAIL_READ_SCOPE);
  });

  test("bounds token bodies and redacts unknown exceptions", async () => {
    const reply = () => Promise.resolve(new Response("a".repeat(33 * 1024)));
    await expect(getGmailAccessToken({ ...client, refreshToken: "stored" }, signal, reply)).rejects.toThrow("oversized authorization response");
    expect(accountErrorMessage(new Error("unexpected-private-data"))).not.toContain("unexpected-private-data");
    expect(accountErrorMessage(new Error("gmail_connection_changed"))).toContain("disconnected during sign-in");
  });

  test("accepts the callback only on its exact loopback host, GET path, and matching single state", () => {
    const host = "127.0.0.1:43211";
    const request = { method: "GET", headers: { host }, url: "/?code=received&state=match" };
    expect(parseCallback(request, redirectUri, "match")).toEqual({ code: "received" });
    expect(parseCallback({ ...request, method: "POST" }, redirectUri, "match")).toBeUndefined();
    expect(parseCallback({ ...request, headers: { host: "other.test" } }, redirectUri, "match")).toBeUndefined();
    for (const url of ["/other?code=received&state=match", "/?code=received&state=wrong", "/?code=a&code=b&state=match",
      "/?code=received&state=match&state=other", "https://other.test/?code=r&state=match"]) {
      expect(parseCallback({ ...request, url }, redirectUri, "match")).toBeUndefined();
    }
    expect(parseCallback({ ...request, url: "/?error=access_denied&state=match" }, redirectUri, "match")).toEqual({ denied: true });
  });

  test("detects an installed consumer root, rejects arbitrary directories and reads bounded local JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "abot-gmail-cli-"));
    try {
      await expect(installationRoot(root)).rejects.toThrow("directory where you run abot start");
      await mkdir(join(root, "local"));
      const configPath = join(root, "local/runtime.config.json");
      await writeFile(configPath, "{}");
      expect(await installationRoot(root)).toMatch(/abot-gmail-cli-/u);
      await rm(configPath);
      await mkdir(join(root, "plugins/gmail"), { recursive: true });
      await writeFile(join(root, "plugins/gmail/plugin.json"), "{}");
      expect(await installationRoot(root)).toMatch(/abot-gmail-cli-/u);
      const path = join(root, "client.json");
      await writeFile(path, JSON.stringify({ installed: { client_id: client.clientId } }));
      expect(await chooseDesktopClient(path)).toEqual({ clientId: client.clientId });
      await writeFile(path, "x".repeat(65537));
      await expect(chooseDesktopClient(path)).rejects.toThrow("Could not read the Desktop app JSON");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
