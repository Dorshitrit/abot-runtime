# Bridge Compatibility

`abot` can be embedded directly by a host application or connected to a
bridge service. The bridge is transport infrastructure. It should not own the
runtime state model.

The Web UI uses the direct local runtime transport by default. The 2.6.0
external Socket path requires the phone-authority protocol below; transport
credentials alone no longer authorize application commands. Local Web UI,
embedded SDK use and locally configured scheduled work remain independent.

## Remote authority (2.6.0)

The Runtime is the enforcement point. A compromised relay can deny service or
observe relayed content, but cannot authorize a request, alter its permissions,
approve a tool or forge an accepted result without the paired phone's key.
This protocol authenticates messages; it does not provide end-to-end encryption.

1. Configure the computer-to-Socket connection. This provides connectivity only.
2. In the local Runtime's Socket dialog, choose **Pair phone**. Scan the QR with
   the unlocked compatible app, or copy its manual pairing code. The invitation
   connects both the phone-to-Socket session and Runtime trust in one scan. It
   is private, single-use and expires within five minutes. The local QR pins the
   Runtime public key; a relay-supplied key is never trusted as a replacement.
3. The phone stores a permanent device key and signs each remote command. The
   app's biometric/device-passcode entry gate unlocks foreground use; individual
   commands do not add another biometric prompt. Runtime responses and acceptance
   acknowledgements are signed with the pinned computer key.

One phone is authoritative per local Runtime environment. Replacing a phone
requires **Revoke phone** locally, then a new local invitation. Revocation
invalidates previous channels independently of the relay. Already accepted
work may continue under its existing owner lifecycle. Pausing, forgetting or
changing the Socket connection does not erase the computer identity or phone
pin. Relay account logout is likewise separate from device trust.

The Runtime advertises `remote_authority_v1`. The updated app declares
`capabilities.remoteAuthority: true`; the relay forwards authority envelopes
without rewriting their contents or issuing execution acknowledgements. Both
the Runtime and app fail closed if the counterpart lacks support. An updated
Runtime remains blocked with an old app or relay, including when the updated
app has not reached an app store. Local operation is still available.

### Wire contract

The registered Socket peer advertises its own `serverFeatures` including
`socket_pairing_v1`; echoed Runtime features are not proof of server support.
The local Runtime owner requests `{type:"socket.pairing.create",id:<UUID>}` on
that registered connection. Socket derives the scoped Runtime ID from the peer
and replies `{type:"socket.pairing.created",id,runtimeId,pairing}` or a correlated
`socket.pairing.error`. `pairing` is the existing weak `abot-pairing` version 1
object. Runtime checks the current connection, target and configured HTTPS origin
before generating its strong invitation. No Runtime enrollment secret is sent
to Socket, and Socket's grant never confers execution authority.

The local QR is `{type:"abot-pairing",version:2,serverUrl,pairingId,code,expiresAt,
runtimeAuthority}`. `runtimeAuthority` is the v1 strong invitation below; the
outer expiry is the earlier expiry. The app redeems only the weak fields with
Socket and completes signed enrollment with Runtime. A lost fresh weak
redemption response is an unknown outcome requiring a new QR; it is not retried
automatically. Once weak credentials are known, the app persists the exact
signed strong pairing attempt before sending it so a lost receipt can be
recovered without repeating enrollment. Older peers fail closed; the local UI
does not offer a separate second QR.

Keys are P-256; public keys use the 65-byte uncompressed X9.63 form encoded as
unpadded base64url. Key IDs are lowercase SHA-256 hex of those bytes. Signatures
are ECDSA-SHA256 in DER form, encoded as unpadded base64url. Sign exactly the UTF-8
bytes of `ABOT-REMOTE-AUTHORITY-V1\n` followed by the **original payload string**;
never parse and reserialize it for verification. Frames are limited to 16 MiB.

The local invitation contains `v:1`, `kind:"abot.runtime.authority"`,
`serverOrigin`, `runtimeId`, `computerId`, `computerPublicKey`, `pairingId`,
`pairingSecret` and `expiresAt`. The relay must never receive `pairingSecret`.
The phone sends `{type:"authority.pair",channelId,payload,signature,proof}`.
Its signed payload contains `v`, `kind:"pair"`, `runtimeId`, `computerId`,
`channelId`, `pairingId`, `phonePublicKey`, `phoneKeyId` and `deviceName`.
`proof` is HMAC-SHA256 of the same signing bytes using the decoded invitation
secret, encoded as unpadded base64url. The Runtime atomically consumes the
invitation and saves the phone pin plus a signed pairing receipt. An identical
retry can recover that receipt after an ambiguous disconnect.

For each connection, the app sends the nonprivileged
`{type:"authority.hello",channelId,computerId,phoneKeyId}`. The signed challenge
contains `v`, `kind:"challenge"`, `runtimeId`, `computerId`, `channelId`,
`phoneKeyId`, `authorityRevision`, `challenge` and `expiresAt`. Challenges last
30 minutes for new admissions. Repeating a hello never resets an existing
counter. Runtime restart or transport disconnect invalidates old challenges.

Commands use `{type:"authority.command",channelId,payload,signature}` with
payload `{v:1,kind:"command",runtimeId,computerId,channelId,authorityRevision,
challenge,sequence,commandId,command}`. The Runtime validates signature, target,
current local pin, revision, nonce and strictly increasing sequence before
dispatch. The first sequence is 1. Authentication is serialized; a request
waiting for a signed approval does not block that approval's admission.
The supported API is an explicit remote allowlist; local administration and
caller-supplied authority fields are rejected.

Runtime frames are `{type:"authority.frame",channelId,payload,signature}`.
Message payloads contain `{v:1,kind:"message",runtimeId,computerId,channelId,
authorityRevision,challenge,sequence,message}`; `message` is the existing full
client-level `relay.ack`, `relay.response`, `relay.event` or `relay.error`.
The relay delivers `{type:"relay.authority",runtimeId,body:frame}`. The app
verifies the pin and full channel binding before exposing messages to its
controllers. Only the request owner's signed acknowledgement with
`body:{requestId,sessionId,status:"accepted"}` proves run admission. A transport
receipt or timeout does not prove acceptance or rejection; reconcile uncertain
outcomes through signed Runtime state without automatically resending work.

`authority.capabilities.request` is a signed command. Its signed response
returns `modelCatalog`, `features` and `allowedModes`. Relay registration or
discovery metadata is only a hint, never authority for model/permission UI.

`{type:"authority.close",channelId}` retires a channel on the current physical
connection. It grants no execution authority. After a client disconnects, the
relay closes idle channels and retains channels with accepted or uncertain
work only for bounded notification delivery until settlement. A fresh hello always creates a fresh challenge after
closure; queued outputs remain bound to the old challenge. Accepted work is
recovered from Runtime state through a new authenticated channel. The relay
may keep separate bounded notification bookkeeping after disconnect; it must
never reuse those records as command or response routing permission.

## Ownership

The runtime owns:

- session storage
- request event persistence
- replayable request state
- final assistant output
- tool routing and execution
- model calls through the configured gateway

The bridge owns:

- client connectivity
- authentication at the transport edge
- live event delivery
- request forwarding
- reconnect and delivery mechanics

Clients should be able to recover from runtime-backed session snapshots and
request replay after reconnecting.

## Optional Presentation Fields

A `completed` event may include `disposition: "blocked"` when the execution
policy has produced a blocked terminal result. The request still has a final
output, but clients should display it as blocked instead of successful. The
same field is retained in replay and the request's `finalState`. Existing sinks
that accept only `completed(output)` remain supported; ordinary completions and
older records omit the field. Clients should not infer this value from answer
text.

Role status (`runtime.state`) and tool events may include `presentationRole`
with `"execution_agent"` or `"auditor"`. These values supply display names for
the canonical `supervisor` and `reviewer` roles respectively. Canonical role IDs,
event names, request routing, and stored model history remain unchanged. Use the
recorded field for live and replayed events; when absent, retain the canonical
role's existing presentation rather than infer it from the currently selected
profile.

## `runtimeId` And Legacy `agentId`

Runtime config and public examples use `runtimeId` to identify the running
runtime instance or environment.

Some bridge-facing protocol fields may still be named `agentId` for
compatibility with existing bridge clients. That field name is transport
compatibility only. It does not mean the runtime has a multi-agent management
model.

When adapting a bridge:

- map the runtime's `runtimeId` to the bridge protocol field expected by the
  bridge
- keep environment names as `prod`, `dev`, or another host-defined profile
- do not introduce agent names such as `main` unless the host actually has an
  agent-management layer
- keep request/session source of truth inside the runtime

## Expected Flow

```text
client
  -> bridge transport
  -> runtime host
  -> runtime sessions/events/tools/model gateway
```

The bridge may cache live delivery state, but durable recovery should come from
runtime-owned session and request state.

## Active Request Steering

Runtime bridge registration advertises optional protocol features. When
`request_steering_v1` is present, the bridge may forward a later user message
to the same active request:

```json
{
  "type": "steer_request",
  "requestId": "request-id",
  "steerId": "client-idempotency-id",
  "text": "Use the shorter format instead"
}
```

The runtime responds with a correlated `steer_ack` and an
`acceptedSequence`, or rejects it when the request is no longer active. The
runtime preserves message order and idempotency but does not interpret whether
the message means refine, redirect, add work, or stop. That remains a model
decision at the next safe model boundary.

Capability discovery is automatic: clients keep their legacy queue behavior
while the feature is absent and may enable steering after the runtime
reconnects and advertises it. No separate runtime flag or client refresh is
required.

## Recoverable Tool Approvals

Managed request handlers expose an optional `approvalControls` transport facet.
When that complete facet is available, registration advertises
`request_approvals_v1`. Embedded or standalone handlers without it retain their
existing live approval behavior. A bridge opts a new `run_request` into saved
approvals with `approvalMode: "durable_v1"`; omitting it keeps the legacy path.
Requesting it from an unsupported handler fails instead of silently downgrading.

The runtime remains the authority for pending approvals, decisions and execution.
The transport does not reconstruct permission from replayed events, introduce an
approval expiry, or store executable continuations. Saved waits use the same
mechanism as the Web UI and survive a runtime restart. Old live-only requests
cannot be converted into saved waits from historical events.

To recover a particular request, send:

```json
{
  "type": "request.approvals.request",
  "correlationId": "recovery-call-id",
  "sessionId": "session-id",
  "requestId": "request-id"
}
```

The corresponding `request.approvals.response` echoes all three identities and
returns `ok`, current pending `approvals`, safe `lifecycle` metadata and
`finalState`. Each pending entry contains the approval `request`; a saved entry
also includes `wait: { generation, waitId, revision }`. Recovery attaches event
delivery only for the exact request. It does not approve, rerun or resume work.
An empty list alone is not evidence that a request completed.

Decisions use a separate correlated call:

```json
{
  "type": "request.approval.decide.request",
  "correlationId": "decision-call-id",
  "sessionId": "session-id",
  "requestId": "request-id",
  "approvalId": "approval-id",
  "generation": "saved-request-generation",
  "waitId": "saved-wait-id",
  "revision": 3,
  "commandId": "stable-decision-id",
  "approved": true
}
```

The `request.approval.decide.response` echoes the routing identities and returns
the owner's decision `result`. A successful transport send is not acceptance.
Use the identity shown with the approval, rather than replacing a stale identity
with the latest one. Preserve `commandId` when reconciling an uncertain outcome;
the owner uses its existing decision receipts to avoid consuming a decision twice.
Resumed events continue on the normal request stream. Neither recovery nor
decision handling guarantees exactly-once external tool effects after a crash.

These examples describe the inner command after authentication. Clients put
the command in the signed envelope above; the Runtime supplies its correlation
ID from the envelope's `commandId`. The relay authenticates transport clients
and bounds routing state, while the Runtime independently authorizes access.
Never infer execution permission from a relay token, client-provided identifier,
snapshot or replay. Discard responses from replaced connections.

## SPARK Companion Chat

Handlers with the optional `sparkChat` facet advertise `spark_chat_v1`.
The feature indicates protocol support, not that a SPARK model is configured.
Open the environment's canonical companion with a correlated request:

```json
{ "type": "spark.chat.open.request", "correlationId": "open-spark" }
```

The `spark.chat.open.response` echoes `correlationId` and returns `ok: true`,
`sessionId`, `modelProfileId`, `toolPermissionMode` and `readiness`. Readiness is
`ready`, `model_required` or `model_unavailable`. Opening creates or reuses the
marked SPARK session without starting a model request. A conflicting unmarked
session is rejected instead of being converted. Load its messages and waiting
requests through the existing session snapshot and approval recovery commands.

Send messages through `run_request` with the returned `sessionId` and an explicit
`toolPermissionMode`. The external relay must validate that mode against the
authenticated client's runtime grant, just as it does for an ordinary request.
At every new SPARK request, the runtime rereads its SPARK preferences and requires
the incoming mode to match. A missing or changed mode fails with
`spark_chat_permission_mismatch`; refresh the SPARK state and let the user retry.
Do not automatically resend a request whose outcome is unknown.

The runtime applies the configured SPARK model rather than the ordinary chat's
model selection. Missing or unavailable models fail before execution. Model
availability is checked against the running environment's configuration; chat
availability does not depend on its collection or proactive-activity toggles.
An unsupported handler rejects SPARK requests with `spark_chat_unsupported`
instead of creating an ordinary conversation under the reserved identifier.

Existing steering, event replay and negotiated durable approvals remain in use.
Resuming a saved approval retains its captured request policy; it does not reread
SPARK settings or start a new request. This capability does not expose SPARK
configuration writes, autonomous notifications, jobs or dashboard management.

## Web UI Transport

The Web UI server supports two transport backends:

- `runtime`: direct local in-process runtime transport. This is the default.
- `bridge`: compatibility proxy to an external bridge that implements the
  runtime bridge HTTP and realtime contract.

Select the bridge proxy explicitly:

```bash
LLM_RUNTIME_WEB_BACKEND=bridge npm run web-ui
```

The direct Web UI transport does not change bridge registration, bridge
authentication, or private app traffic.

## External Bridge Adapter Contract

An external bridge can be private, public, local, or hosted. The runtime only
requires it to expose the bridge transport configured for the Web UI:

```text
LLM_RUNTIME_WEB_BACKEND=bridge
LLM_RUNTIME_WEB_API_BASE_URL=http://127.0.0.1:8787/abot/api
LLM_RUNTIME_WEB_REALTIME_URL=ws://127.0.0.1:8787/abot/realtime
LLM_RUNTIME_WEB_HEALTH_URL=http://127.0.0.1:8787/abot/health
LLM_RUNTIME_WEB_AGENT_MODE_URL=http://127.0.0.1:8787/abot/agent-mode
LLM_RUNTIME_WEB_API_TOKEN=<bridge token>
```

The Web UI forwards `/web-api/*` to the configured API base path, forwards
`/web-realtime` to the configured realtime WebSocket, and forwards health and
mode checks to their configured endpoints.

For compatibility with bridge protocols that still use legacy naming, the
external bridge adapter mirrors `environment` or `environmentId` into
`agentId`. This compatibility mapping is isolated to the external bridge
adapter; runtime config and public examples remain environment-based.
