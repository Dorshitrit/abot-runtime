"use strict";

const { randomBytes, createHash } = require("node:crypto");
const { openAuthorizationCallback } = require("./loopback.cjs");
const { AccountMessage } = require("./messages.cjs");

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DESKTOP_SETUP = "https://console.cloud.google.com/auth/overview/personal?apis=ws%2Cwsmcp%2Ctasksmcp&clientType=desktop&isAgent=true";

function readDesktopClient(json) {
  const client = json?.installed;
  const clientId = client?.client_id;
  if (typeof clientId !== "string" || clientId.length > 256 || !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/u.test(clientId))
    throw new AccountMessage("Choose the Desktop app client JSON downloaded from Google Cloud personal mode.");
  const clientSecret = client.client_secret;
  if (clientSecret === undefined) return { clientId };
  if (!isTokenString(clientSecret)) throw new AccountMessage("The Desktop app JSON has an invalid client secret. Download it again.");
  return { clientId, clientSecret };
}

function isTokenString(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,8192}$/u.test(value);
}

async function readGrant(response) {
  const limit = 32 * 1024;
  const reader = response.body?.getReader();
  if (!reader) throw new AccountMessage("Google returned an empty authorization response. Try again.");
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new AccountMessage("Google returned an oversized authorization response. Try again.");
      }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks, total).toString("utf8")); }
    catch { throw new AccountMessage("Google returned an unreadable authorization response. Try again."); }
  } finally {
    reader.releaseLock();
  }
}

function createDesktopOAuth({ product, resource, scopes }) {
  const scope = [...scopes].sort().join(" ");

  function authorizationUrl(clientId, redirectUri, state, verifier) {
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: "code",
      scope, resource, state, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      access_type: "offline", prompt: "select_account consent", include_granted_scopes: "false",
    });
    return url.toString();
  }

  function requireReadOnlyToken(grant, requestedScope) {
    if (!isTokenString(grant?.access_token) || typeof grant.token_type !== "string" || grant.token_type.toLowerCase() !== "bearer")
      throw new AccountMessage(`Google did not return a usable ${product} token. Run ${product} connect again.`);
    // RFC 6749 §§5.1 and 6 allow omission when the refreshed scope equals the explicitly requested scope.
    if (grant.scope === undefined && requestedScope === scope) return;
    if (typeof grant.scope !== "string" || grant.scope.split(" ").sort().join(" ") !== scope)
      throw new AccountMessage(`Google did not confirm exactly the read-only ${product} permission. Reconnect using a dedicated personal Desktop client.`);
  }

  async function requestGrant(client, fields, signal, fetchImpl) {
    const body = new URLSearchParams({ ...fields, client_id: client.clientId, resource });
    if (client.clientSecret) body.set("client_secret", client.clientSecret);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    let response;
    let grant;
    try {
      response = await fetchImpl(TOKEN_ENDPOINT, { method: "POST", body, redirect: "error", signal: deadline });
      if (response.ok || response.status === 400) grant = await readGrant(response);
      else await response.body?.cancel();
    } catch (error) {
      if (error instanceof AccountMessage) throw error;
      if (signal.aborted) throw new AccountMessage(`${product} authorization was cancelled.`);
      throw new AccountMessage("Could not reach Google's token service. Check the connection and try again.");
    }
    if (grant?.error === "invalid_grant")
      throw new AccountMessage(`Google authorization has expired or was revoked. Run ${product} connect again.`);
    if (!response.ok) throw new AccountMessage(`Google declined ${product} authorization. Check the Desktop client and run ${product} connect again.`);
    requireReadOnlyToken(grant, fields.scope);
    return grant;
  }

  async function authorize(client, {
    signal, showAuthorization, fetchImpl = fetch, startCallback = openAuthorizationCallback,
  }) {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(64).toString("base64url");
    const callback = await startCallback(state, signal, product);
    try {
      signal.throwIfAborted();
      showAuthorization(authorizationUrl(client.clientId, callback.redirectUri, state, verifier));
      const code = await callback.code;
      const grant = await requestGrant(client, {
        grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: callback.redirectUri,
      }, signal, fetchImpl);
      if (!isTokenString(grant.refresh_token))
        throw new AccountMessage(`Google did not grant offline access. Run ${product} connect again and approve the requested permission.`);
      return { ...client, refreshToken: grant.refresh_token };
    } finally {
      callback.close();
    }
  }

  async function getAccessToken(credentials, signal, fetchImpl = fetch) {
    const grant = await requestGrant(credentials, {
      grant_type: "refresh_token", refresh_token: credentials.refreshToken, scope,
    }, signal, fetchImpl);
    return grant.access_token;
  }

  return { authorize, getAccessToken };
}

module.exports = { createDesktopOAuth, DESKTOP_SETUP, readDesktopClient };
