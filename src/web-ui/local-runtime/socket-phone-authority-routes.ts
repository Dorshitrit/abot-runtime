import type { IncomingMessage, ServerResponse } from "node:http";
import qrcode from "qrcode-generator";
import type { SocketConnectionManagement } from "../../runtime/socket-connection/contracts.js";
import { assertConfigMutationRequest } from "./config-mutation-request.js";
import { readBody, readJsonBody, requestEnvironmentId, sendJson } from "./http.js";

/** Called only after the parent Socket route's local-origin authority check. */
export async function handleSocketPhoneAuthorityRoute(route: string, request: IncomingMessage,
  response: ServerResponse, clientFor: (environmentId: string) => SocketConnectionManagement, defaultEnvironment: () => string) {
  if (route !== "socket-connection/phone" && !route.startsWith("socket-connection/phone/")) return false;
  const action = route.slice("socket-connection/phone/".length);
  const reading = route === "socket-connection/phone" && request.method === "GET";
  if (!reading && (request.method !== "POST" || !["invite", "revoke"].includes(action))) {
    sendJson(response, 405, { ok: false, error: "method_not_allowed" }); return true;
  }
  if (!reading) assertConfigMutationRequest(request);
  const body = reading ? null : readJsonBody(await readBody(request, { maxBytes: 4096 }));
  const client = clientFor(requestEnvironmentId(new URL(request.url ?? "/", "http://localhost"), body, defaultEnvironment()));
  if (reading) { sendJson(response, 200, { ok: true, authority: await client.phoneAuthorityStatus() }); return true; }
  if (!Number.isSafeInteger(body?.expectedRevision) || Number(body?.expectedRevision) < 0)
    throw new Error("remote_authority_revision_conflict");
  const input = { expectedRevision: body!.expectedRevision as number };
  if (action === "revoke") {
    sendJson(response, 200, { ok: true, authority: await client.revokePhoneAuthority(input) }); return true;
  }
  const invitation = await client.createPhoneInvitation(input);
  const payload = JSON.stringify(invitation);
  const qr = qrcode(0, "M");
  qr.addData(payload, "Byte");
  qr.make();
  const svg = qr.createSvgTag({ scalable: true, margin: 4 });
  sendJson(response, 200, { ok: true, invitation, payload, qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}` });
  return true;
}
