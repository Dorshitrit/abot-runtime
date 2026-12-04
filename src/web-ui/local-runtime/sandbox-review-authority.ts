import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hasSameOrigin } from "./config-mutation-request.js";
import { dialogLifetime, directReviewAddress, frameReviewAddress, hasReviewHostAuthority,
  hasReviewShell, reviewOrigin, verifyFrameReviewAddress, type ReviewAddress } from "./sandbox-review-grants.js";
import { page } from "./sandbox-review-pages.js";

export function denySandboxReview(res: ServerResponse) {
  res.setHeader("referrer-policy", "no-referrer");
  res.statusCode = 403;
  res.end(page("Open the conversation", "<p>Reload ABot on this computer and open the files beneath the reply.</p>"));
}

function setReviewPolicy(res: ServerResponse, framed = false) {
  res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors " +
    (framed ? "'self'" : "'none'") + "; base-uri 'none'");
}

/** An admitted iframe receives separate, exact-address grants for its links and form actions. */
export async function acceptReviewNavigation(req: IncomingMessage, res: ServerResponse, url: URL,
  scope: string, listAddress: string, allowPublishedLoopback = false): Promise<ReviewAddress | undefined> {
  res.setHeader("cache-control", "private, no-store");
  setReviewPolicy(res);
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cross-origin-resource-policy", "same-origin");
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (!hasReviewHostAuthority(req, allowPublishedLoopback) || !hasSameOrigin(req) ||
      req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-mode"] !== "navigate") {
    denySandboxReview(res);
    return;
  }
  const dest = req.headers["sec-fetch-dest"], grants = url.searchParams.getAll("frame");
  if (dest === "document" && !grants.length) {
    res.setHeader("referrer-policy", "strict-origin");
    return directReviewAddress;
  }
  const origin = reviewOrigin(req);
  if (dest === "iframe") {
    if (grants.length === 1) {
      url.searchParams.delete("frame");
      const address = verifyFrameReviewAddress(origin, scope, req.method ?? "", url, grants[0]);
      if (address) {
        setReviewPolicy(res, true);
        // Sending only the origin keeps URL grants out of Referer and preserves Origin on form POST.
        res.setHeader("referrer-policy", "strict-origin");
        return address;
      }
    } else if (!grants.length && req.method === "POST" && url.pathname + url.search === listAddress) {
      const shell = await activatedFormToken(req, "shell");
      if (shell && hasReviewShell(req, shell)) {
        const address = frameReviewAddress(origin, scope, Date.now() + dialogLifetime);
        setReviewPolicy(res, true);
        res.writeHead(303, {location: address(listAddress)});
        res.end();
        return;
      }
    }
  }
  denySandboxReview(res);
}

type Confirmation = { authority: string; expires: number };
const confirmations = new Map<string, Confirmation>();
export function issueConfirmation(authority: string) {
  const now = Date.now();
  for (const [key, entry] of confirmations) if (entry.expires < now) confirmations.delete(key);
  while (confirmations.size >= 512) confirmations.delete(confirmations.keys().next().value!);
  const token = randomBytes(32).toString("hex");
  confirmations.set(token, {authority, expires: now + 5 * 60_000});
  return token;
}

async function activatedFormToken(req: IncomingMessage, field: "confirmation" | "shell"): Promise<string | undefined> {
  if (req.headers.origin !== reviewOrigin(req) || req.headers["sec-fetch-user"] !== "?1" ||
      req.headers["content-type"] !== "application/x-www-form-urlencoded") return;
  const prefix = field + "=", expected = prefix.length + 64;
  if (Number(req.headers["content-length"]) !== expected || req.headers["transfer-encoding"]) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const value = Buffer.from(chunk);
    if ((bytes += value.length) > expected) return;
    chunks.push(value);
  }
  const body = Buffer.concat(chunks).toString("latin1"), token = body.slice(prefix.length);
  if (body.startsWith(prefix) && /^[a-f0-9]{64}$/u.test(token)) return token;
}

export async function consumeConfirmation(req: IncomingMessage, authority: string) {
  const token = await activatedFormToken(req, "confirmation"), saved = token && confirmations.get(token);
  if (!token || !saved || saved.authority !== authority || saved.expires <= Date.now()) return false;
  confirmations.delete(token);
  return true;
}

export function sendWriteResult(res: ServerResponse, code: number, message: string) {
  res.writeHead(code, {"content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; frame-ancestors 'self'; base-uri 'none'"});
  // Callers supply constant user-facing text; filenames and tool output never enter this result document.
  res.end('<!doctype html><meta charset="utf-8"><meta name="abot-sandbox-file-action" content="' +
    (code === 200 ? "ok" : "error") + '"><body>' + message + '</body>');
}

export async function hasActivatedFileShell(req: IncomingMessage): Promise<boolean> {
  if (req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-mode"] !== "navigate" ||
      req.headers["sec-fetch-dest"] !== "iframe") return false;
  const shell = await activatedFormToken(req, "shell");
  return Boolean(shell && hasReviewShell(req, shell));
}
