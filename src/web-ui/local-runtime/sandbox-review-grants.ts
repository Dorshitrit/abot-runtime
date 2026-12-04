import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { hasLoopbackRequestAuthority } from "../request-authority.js";
import { hasLocalRuntimeRequestAuthority } from "../system-host-setup/local-request-authority.js";
import { hasSameOrigin } from "./config-mutation-request.js";

const shellLifetime = 8 * 60 * 60_000;
export const dialogLifetime = 10 * 60_000;
const shells = new Map<string, {origin: string; expires: number}>();
const signingKey = randomBytes(32);
export type ReviewAddress = (path: string, method?: "GET" | "POST") => string;
export const directReviewAddress: ReviewAddress = path => path;

export function reviewOrigin(req: IncomingMessage): string {
  const scheme = "encrypted" in req.socket && req.socket.encrypted ? "https:" : "http:";
  return new URL(scheme + "//" + req.headers.host).origin;
}

export function hasReviewHostAuthority(req: IncomingMessage, published: boolean): boolean {
  return hasLocalRuntimeRequestAuthority(req) || (published &&
    !("encrypted" in req.socket && req.socket.encrypted) && hasLoopbackRequestAuthority(req));
}

/** Only the Runtime's top-level static app HTML receives a dialog-opening capability. */
export function issueReviewShell(req: IncomingMessage, allowPublishedLoopback: boolean): string | undefined {
  const site = req.headers["sec-fetch-site"];
  if (req.method !== "GET" || (site !== "none" && site !== "same-origin") ||
      req.headers["sec-fetch-dest"] !== "document" || req.headers["sec-fetch-mode"] !== "navigate" ||
      !hasReviewHostAuthority(req, allowPublishedLoopback) || !hasSameOrigin(req)) return;
  const now = Date.now();
  for (const [key, shell] of shells) if (shell.expires <= now) shells.delete(key);
  while (shells.size >= 256) shells.delete(shells.keys().next().value!);
  const token = randomBytes(32).toString("hex");
  shells.set(token, {origin: reviewOrigin(req), expires: now + shellLifetime});
  return token;
}

export function hasReviewShell(req: IncomingMessage, token: string) {
  const shell = shells.get(token);
  return Boolean(shell && shell.origin === reviewOrigin(req) && shell.expires > Date.now());
}

function proof(origin: string, scope: string, method: string, url: URL, expires: number, dialog: string) {
  const query = new URLSearchParams(url.search);
  query.sort();
  return createHmac("sha256", signingKey).update(JSON.stringify([origin, scope, method, url.pathname, query.toString(), expires, dialog])).digest();
}

/** Each generated link can authorize only its original request, within the same dialog lifetime. */
export function frameReviewAddress(origin: string, scope: string, expires: number, dialog = randomBytes(16).toString("hex")): ReviewAddress {
  return (path, method = "GET") => {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.searchParams.has("frame")) throw new Error("sandbox_review_reference");
    url.searchParams.set("frame", expires + "." + dialog + "." + proof(origin, scope, method, url, expires, dialog).toString("hex"));
    return url.pathname + url.search;
  };
}

export function verifyFrameReviewAddress(origin: string, scope: string, method: string, url: URL, token: string) {
  const match = /^(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64})$/u.exec(token);
  if (!match) return;
  const expires = Number(match[1]);
  if (expires <= Date.now() || expires > Date.now() + dialogLifetime) return;
  if (!timingSafeEqual(Buffer.from(match[3], "hex"), proof(origin, scope, method, url, expires, match[2]))) return;
  return frameReviewAddress(origin, scope, expires, match[2]);
}
