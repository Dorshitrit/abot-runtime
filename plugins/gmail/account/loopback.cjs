"use strict";

const { createServer } = require("node:http");
const { timingSafeEqual } = require("node:crypto");
const { AccountMessage } = require("./messages.cjs");

function matchesState(value, expected) {
  if (typeof value !== "string" || value.length !== expected.length) return false;
  const actualBytes = Buffer.from(value);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function parseCallback(request, redirectUri, state) {
  if (request.method !== "GET" || request.headers.host !== new URL(redirectUri).host) return;
  if (!request.url.startsWith("/?") || request.url.length > 8192) return;
  const url = new URL(request.url, redirectUri);
  const states = url.searchParams.getAll("state");
  if (states.length !== 1 || !matchesState(states[0], state)) return;
  const codes = url.searchParams.getAll("code");
  if (url.searchParams.has("error")) return { denied: true };
  if (codes.length !== 1 || !codes[0] || /\s/u.test(codes[0])) return;
  return { code: codes[0] };
}

async function openAuthorizationCallback(state, signal, product = "Gmail") {
  signal.throwIfAborted();
  let redirectUri;
  let resolveCode;
  let rejectCode;
  let finished = false;
  const code = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  // A browser or signal can resolve this before the caller has finished opening the browser.
  void code.catch(() => {});
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Connection", "close");
    const callback = redirectUri && !finished && parseCallback(req, redirectUri, state);
    if (!callback) {
      res.writeHead(400).end(`This request does not match an active ${product} sign-in.`);
      return;
    }
    finished = true;
    if (callback.denied) {
      res.end("Sign-in was declined. Return to ABot.");
      rejectCode(new AccountMessage("Google sign-in was declined. Run connect to try again."));
      return;
    }
    res.end("Google sign-in returned to ABot. Return to ABot to see your connection status.");
    resolveCode(callback.code);
  });
  const close = () => {
    signal.removeEventListener("abort", abort);
    server.close();
    server.closeAllConnections();
  };
  const abort = () => {
    finished = true;
    rejectCode(new AccountMessage(`${product} sign-in was cancelled or timed out. Run connect to try again.`));
    close();
  };
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
    });
    redirectUri = `http://127.0.0.1:${server.address().port}`;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return { redirectUri, code, close };
  } catch {
    close();
    throw new AccountMessage("Could not open the local callback for Google sign-in. Run connect on the computer where ABot runs.");
  }
}

module.exports = { openAuthorizationCallback, parseCallback };
