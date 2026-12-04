import type { IncomingMessage } from "node:http";
import { hasLoopbackRequestAuthority } from "../request-authority.js";
import { hasSameOrigin } from "./config-mutation-request.js";
import { isLocalNativeFileRequest } from "./conversation-file-native-request.js";

/** Published loopback management requires trust supplied by the listener owner. */
export function isLocalRuntimeManagementRequest(request: IncomingMessage, allowPublishedLoopback = false): boolean {
  if (isLocalNativeFileRequest(request)) return true;
  if (!allowPublishedLoopback) return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  if (!hasSameOrigin(request)) return false;
  if ("encrypted" in request.socket && request.socket.encrypted) return false;
  return hasLoopbackRequestAuthority(request);
}
