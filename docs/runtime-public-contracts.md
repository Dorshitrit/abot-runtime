# Runtime Public Contracts

This document describes the stable runtime contracts that host applications can
depend on. It intentionally does not describe internal request execution,
role orchestration, model, or context modules.

## Public Entrypoints

Use package exports from `package.json`:

- `@abot-ai/runtime/runtime`
- `@abot-ai/runtime/runtime/config`
- `@abot-ai/runtime/runtime/composition`
- `@abot-ai/runtime/runtime/default-adapters`
- `@abot-ai/runtime/runtime/adapters`
- `@abot-ai/runtime/runtime/ports`
- `@abot-ai/runtime/plugin-sdk`
- `@abot-ai/runtime/model-gateway`

Do not import from `src/runtime/request`, `src/runtime/orchestration`,
`src/runtime/steps`, `src/runtime/model`, `src/runtime/context`, or
`src/runtime/events` in a host application. Those modules are internal and may
move while public ports remain stable.

## RuntimeDependencies

`createDefaultRuntimeDependencies(config)` returns the current default
composition:

- `config`
- `host`
- `sessions`
- `attachments`
- `tools`
- `models`
- `events`

Hosts may replace any dependency except `config` through
`RuntimeDependencyOverrides`.

## RuntimeHost

`RuntimeHost.start(options)` accepts the current runtime and adapter boundary:

- `runtimeConfig`
- `runtimeId`
- `agentBridgeUrl`
- `agentBridgeToken`
- `eventSinkFactory`
- `modelGatewayClient`
- `sessionStore`
- `attachmentStore`
- `toolRegistry`

Hosts may use `createDefaultRuntimeDependencies(config)` for default adapters or
inject their own ports. Injected ports are responsible for preserving the same
semantic contracts described below.

`conversationContextProvider`, `skillProvider`, and `workspaceProvider` are not
`RuntimeHostStartOptions`.

## SessionStore

`SessionStore` is the source of truth for durable session state. It owns:

- session records and snapshots
- user and assistant messages
- request stream lifecycle
- persisted request events
- request replay by `requestId`
- message deletion and session reset operations

Request event replay is append-only from the runtime perspective. Consumers
should treat event sequence order as meaningful and should not infer final
request success from a single event when later failure/completion events exist.

## RuntimeAttachmentStore

`RuntimeAttachmentStore` owns durable request attachment storage and
session-bound reference validation:

- `saveAttachment(input)`
- `validateAttachmentReferences(attachments, options?)`
- `resolveAttachment(attachment)`
- optional `deleteAttachment(attachment, options?)`
- `deleteSessionAttachments(sessionId)`

`createDefaultRuntimeDependencies(config)` exposes this port as
`runtime.attachments`; pass it to `RuntimeHost.start(...)` as
`attachmentStore`.

Attachment references use `kind: "image" | "file"`. Supported images continue
through the model vision input. The built-in chat reader resolves documents
from persisted user messages in the same session through the current turn.
It supplies bounded metadata separately from the user text and returns extracted
text on demand. Plugins still receive only the current request's uploads through
`requestAttachments`. The Runtime never inserts binary document payloads into
model context. The `local-search` plugin can search bounded
filenames or text only beneath configured agent-work and workspace roots.

## EventSink

`EventSink` is the UI/bridge event output boundary for one request. Stable
methods are:

- `publish(payload)`
- `event(name, extra)`
- `runtimeState(state)`
- `token(token)`
- `legacyToken(text)`
- `thinkingDelta(delta, accumulatedText)`
- `completed(output)`
- `failed(error, details)`
- `drain()`
- `dispose()`

`event(name, extra)` preserves the raw runtime event name in the payload while
UI-facing status helpers may add display-oriented names. Consumers that need
logic should key off raw event names and payload fields, not display strings.

Planner events follow snapshot-plus-diff semantics:

- `planner.plan.created` and `planner.plan.updated` carry the current plan
  snapshot.
- `planner.plan.item.*` events are timeline/update events for individual plan
  items.
- Planner payloads retain `stage=development_plan` for client compatibility.
  This field is presentation metadata and does not identify a runtime loop.

These events describe Supervisor plans and remain readable for historical
Planner calls.
The Execution Agent also uses them when it explicitly adopts a `planner.graph`
proposal and reports progress. The advisory result alone creates no plan events.

Supervisor delegation is reported by `role.delegated` only after a direct
child call is committed under the Supervisor root contract. Its payload carries
`callerCallId`, `callerRole`, `childCallId`, `childRole`, and the exact canonical
`objective` (up to 8,192 characters). The ordinary request envelope supplies
request identity and ordering. The event records accepted delegation, not child
execution success, request completion, or a change of active display role; it has
no `stage` or `phase`. Each Worker dispatched from a Supervisor plan is a
direct child. Execution Agent calls and historical nested Worker calls under
a Planner are outside this event's scope.

The event uses existing request-event persistence and replay. Resuming an
already-open child after approval does not emit another delegation. Clients
identify each delegation by request identity, generation when present, and
`childCallId`; repeated objectives or recipient roles do not establish duplicates.
The Web UI retains these records in the Supervisor card, with an expandable
preview of the original objective, separately from its latest status. Older
sessions without recorded delegation events retain their existing presentation.
Projection adds no model invocation or model-visible context and preserves the
existing synchronous commit-observer and event-delivery failure behavior.

Historical SUPER sessions can contain `role.returned` for a Planner return
to the Supervisor after its canonical `child_returned` commit. Its payload carries
`callerCallId`, `callerRole=supervisor`, `childCallId`, `childRole=planner`,
`outcome=completed|failed`, and the exact committed result `summary`. The summary
is not truncated to the delegation objective limit. The event is a historical
role result, not a request-terminal status or proof that a plan was created. It
has no `stage` or `phase`, and neither nested returns nor Execution Agent
advisories produce it.

Return receipts use the same request persistence and replay as delegations,
with a separate identity namespace keyed by request, generation when present,
and child call. Restoring an existing result or continuing after approval does
not emit it again. The Planner card shows an expandable result or failure
receipt and suppresses an earlier generic planning summary; a later planning
activation still has its own status. Legacy sessions without this event do not
infer a result. Model calls, model context, and existing synchronous observer
failure handling are unchanged by this projection.

Runtime capabilities use the stable tool event envelope. Adapter-owned
presentation metadata supplies the tool, operation and action type; target
metadata contains only resolved logical paths. Physical
roots and opaque subject identities are never exposed. A plugin may opt into
bounded input or result excerpts through its declared event presentation.
These excerpts are display data, not additional model instructions or evidence.
These events describe capability execution only. Only `planner.plan.*` events
report canonical item-status changes or semantic progress.

Tool events use the current tool execution boundary:

- `tool.started`
- `tool.payload.started`
- `tool.payload.completed`
- `tool.payload.failed`
- `tool.completed`

A `tool.completed` event with `ok: true` proves only that the tool step
succeeded. It does not prove the user request is complete.

Registered-tool events may include an optional `executionId` shared by their
payload, approval and execution stages. Clients correlate with
`(requestId, executionId)` rather than matching tool names or arrival order.
Payload publication still occurs after canonical admission. Older events without
this field do not establish a lifecycle pairing.

The same adapter boundary may include `executorRole` and `roleCallId` from the
canonical role call. Clients can place the action under its executor even when
the active role has changed before completion. These fields are display identity;
they do not change runtime stages, tool parameters, approval inputs or evidence.
The root role identifier remains `supervisor` regardless of its selected contract.

Input `eventPresentation.metadata` mappings support typed boolean parameters
without converting strings or numbers into booleans. Omitted or mistyped values
use a declared default or remain absent. The system command declaration exposes
its `elevated` flag (default false) in activity and approval evidence.

Input `eventPresentation.metadata` string mappings may opt into `maxLength`
(an integer from 1 to 4,096) and `preserveWhitespace` (boolean). These options
apply to string mappings. `preserveWhitespace` is also supported on string arrays:
opted-in arrays preserve empty values and positions, show up to 32 items bounded
to 500 characters each, and include `<key>Truncated` and `<key>OmittedCount`.
Existing mappings keep their 500-character,
trimmed display summaries. Opted-in strings expose a companion
`<key>Truncated` flag, preserve text when requested and avoid splitting Unicode
surrogate pairs. They affect client display only, never accepted tool inputs.
The system command plugin declares its full 4,096-character command bound;
clients render that recorded command as inert text, separately from model intent.

`eventPresentation.resultMetadata` maps optional display keys to existing tool
result fields through `{path, kind, jsonPath?}` descriptors. Paths select `content` or an
own-property path under `data` (at most four segments). Kinds are `preview`,
`number` and `boolean`, with at most 16 mappings. A preview is limited to 1,200
characters and 20 lines, with a 2,400-character total preview budget per event;
its companion `<key>Truncated` flag describes preview clipping, independently
of source-result truncation. Missing or mismatched fields are omitted. Valid
declared values take precedence over generic metadata; omitted fields retain
the existing fallback metadata. Projection
does not mutate tool results, canonical evidence, action references or model
context. The client renders excerpts as inert text and never reconstructs an
old result by re-reading the current file or memory store.

For JSON-string tool outputs, an optional `jsonPath` selects a scalar inside
`path: "content"`. Selectors contain at most four dot-separated own-property
segments; arrays accept only canonical indexes from 0 to 255. Prototype keys,
expressions and wildcards are not allowed. JSON is parsed lazily at most once per
projection, with a 256 KiB UTF-8 content ceiling. Oversized, malformed, missing or
mistyped values are omitted without failing tool execution. Existing descriptors
without `jsonPath` keep their previous behavior and preview budgets.

## ToolRegistry

`ToolRegistry` owns active tool capability discovery and execution:

- `listDefinitions(taskType?)`
- `getDefinition(name)`
- `getAdapter(name)`
- `hasToolsAvailable()`
- `getImplementations()`
- `execute(call, options?)`

Runtime orchestration must treat the registry as the capability authority. Tool
names, normal-invocation contracts, payload-channel specs, and plugin-provided
tools belong to the registry/tool layer, not to core orchestration. The frozen
execution policy determines whether the canonical Worker or root may bind an
offered capability; both principals use the same registry and adapter engine.

`ToolModule.adapter` is the tool-layer extension point for call-shape
normalization. Built-in tool packs and runtime plugin tools may provide an
adapter. The parser may invoke an adapter generically through the active
registry, but tool-specific aliases, compatibility rewrites, or routing from one
legacy tool shape to a current tool must live in the owning tool module or pack,
not in parser or runtime orchestration code.

## ToolDefinition And ToolExecutionResult

`ToolDefinition.routingCapability` and `developmentRoles` are deprecated.
The loader validates them for older plugins and discards them. The same
applies to legacy plugin `controlsRefinement`. Operation `priority` ranks eligible matches in tool search.
Use [catalog groups](plugins.md#manifest-contract) for discovery. The plugin
reports success or failure in `ok` and supplies evidence of any changes in the
execution result. Permissions and approval requirements still apply to each call.
Model-facing availability and controls come from the registered
`normalInvocation` contract.

A normal-invocation contract accepts at most 32 operations. This bounds the
registered operation catalog; it does not limit invocation frequency or the
number of user-created scheduled Jobs.

Top-level normal-invocation input properties may include optional `description`
and `example` documentation; see [the plugin contract](plugins.md#manifest-contract)
for limits and authoring rules. Registered adapters carry it separately from
structural controls as optional `controlDocumentation`. Only selected remaining
controls assignments under the SUPER policy project it to the model. Each invocation
keeps its exact capability/slot binding; selection controls already frozen and
staged payload fields are excluded.

Documentation is derived from the bound descriptor for the current model call.
It does not enter canonical evidence, execution parameters, prepared invocation
snapshots, or action fingerprints. Existing approval restoration and compaction
source identities are unchanged. Optional `null` retains its omission semantics;
no argument defaults or execution authority are introduced by examples.

Every plugin-handler return is normalized by `ToolRegistry` into one complete
`ToolExecutionResult`, whether the operation succeeds or fails. The selected
tool identity is Runtime-owned; plugins provide the operation result. The
public envelope contains:

- `ok`: execution success
- `tool`: the non-empty selected capability id added by `ToolRegistry`
- `content` holds the exact operation text
- `summary` optionally provides a distinct description of that text
- `change` optionally carries an independent change receipt in the same `ResultContent` shape
- `actions` optionally records tool-owned action summaries
- `exitCode`, `stdout`, `stderr`, `error`, `errorCode` and `interruption` convey process and failure details
- `data` optionally carries structured output for model evidence and automation bindings
- `media` and `contextTextFields` support image and large-text delivery

Only `ok` and `content` are required from the plugin. The tool identity comes
from the registry. A successful call only establishes its reported result.
The [plugin migration guide](plugins.md#reporting-results-and-upgrading-plugins)
lists the deprecated result fields and older host requirements.

The complete result is a mandatory canonical evidence object. Before capability
settlement, the Runtime validates that it contains only plain JSON-safe data and
fits the 256 KiB serialized envelope boundary. Registered results may declare
`contextTextFields` (`content`, `stdout`, or `stderr`) whose exact text bodies are
budgeted by the existing model-context admission and compaction path. The text
is retained exactly in the corresponding internal channel. Metadata stays byte-bounded.
Results without this declaration retain the complete-result byte limit.
Functions, symbols, accessors, cycles, non-plain prototypes, non-finite numbers,
and oversized metadata fail
explicitly. The Runtime does not silently truncate, partially parse, or discard
structured fields.

The SDK and registered-tool adapter share the [result content contract](tool-execution-result-evidence-contract.md#shared-content-contract)
in `registered_tool_execution_result_v1`. Runtime-owned rejections and generic
adapters use their corresponding canonical envelopes. The capability engine
atomically settles the operation outcome and exactly one validated canonical
adapter result in the RoleCall ledger. A settled execution cannot omit that
evidence, and a running execution cannot carry it.

The runtime binds each direct result to its producing call. A direct
root keeps its strict native assistant-tool-call / linked-tool-result lane. A
delegated Worker receives its own complete adapter result through
`runtime_request_tool_results_v1`, and later payload authoring in that same call
receives the same canonical evidence. A planned Worker's direct results cover
only its own call. In SUPER, a verified Worker report can carry original output
to the Supervisor or to another Worker through a bound dependency. These
handoffs preserve the originating execution ID. Unrelated calls and requests
do not inherit that evidence.

This lifecycle is generic for every registered plugin and must not require
plugin-specific Runtime projection code. See
[tool-execution-result-evidence-contract.md](tool-execution-result-evidence-contract.md)
for the producer rules, lifecycle, authority boundary, compaction semantics,
and compatibility guarantees.

## SkillProvider

`SkillProvider` owns model-facing skill text:

- `getActionContext(action)`

The default provider projects this context only from the selected capability's
mapping in its loaded plugin manifest. It has no built-in, file-backed, or
composite skill source.

## WorkspaceProvider

`WorkspaceProvider.getSystemSummary()` provides host/workspace context. This is
context only; filesystem truth for a requested mutation or verification still
comes from tool execution results.

`WorkspaceProvider` and its public adapters remain standalone public contracts;
they are not `RuntimeHost.start(...)` options.

## ModelGatewayClient

`ModelGatewayClient` owns model invocation transport:

- `invoke(params)` for streamed/chat-style model steps
- `invokeRaw(params)` for raw payload generation

Callers provide intent fields such as `modelStep`, `agentMode`,
`modelPreference`, `modelPolicy`, and optional overrides. Model routing belongs
to the model gateway policy, not request orchestration.

Text-only message arrays retain their existing transport contract. When a
message array contains the native tool-interaction lane, it is strict: one
assistant message carries non-empty `toolCalls`, each exact call is followed in
order by its matching `role: "tool"` result, and call id, tool name, arguments,
and result content are not semantically rewritten. The gateway validates this
linkage before provider projection, and token accounting includes the complete
lane. `execution-agent-v1` uses this lane to resume the same canonical root
after direct capability settlement; it is not a second tool or evidence store.

## Runtime Completion Semantics

The canonical root alone owns request completion and the final user-facing
response. Its frozen model-facing contract is Supervisor under the omitted
default `supervisor-worker-v1` policy and Execution Agent under the opt-in
`execution-agent-v1` policy. The Supervisor can delegate one Worker or use
`create_plan` to declare ordered Worker assignments. The runtime dispatches
them in order and returns their results to the Supervisor. EA retains its
advisory Planner and Auditor. Historical Planner and Reviewer receipts remain readable.
Each result returns to its exact caller. The RoleCall ledger validates state
transitions; capability adapters establish only their reported operation
outcomes. No layer should combine these owners into a transcript-shaped
conditional or infer completion from one successful tool event.

The default policy keeps the established normalized final-text behavior.
`execution-agent-v1` alone selects exact terminal text mode: its committed
terminal string, including raw non-empty `execution.response` output, passes
through the same finalizer without trimming. This presentation choice does not
create a policy-specific persistence or completion path.

## Prompt And Policy Contracts

Prompt text parsed into a Supervisor, Execution Agent, Planner Graph, Worker
or Auditor action is part of the runtime contract. Changing a role action,
advisory result or capability envelope requires coverage at its owning parser,
ledger or capability boundary. The Execution Agent uses `planner.graph` and
`auditor.decision`. SUPER retains `planner.decision` and `reviewer.decision`
for configuration and history only.

Current SUPER Workers resume the same assignment after approval. If a Worker
is waiting under a legacy Planner, the active caller chain requires that
retired role. The host returns `approval_resume_unavailable` before executing
the pending tool. The request remains cancellable. Cancel it, check which
actions already settled and submit a fresh request for the remaining work.
Completed Planner history alone does not prevent resumption.

Prompt and policy ownership is tracked in
[runtime-prompt-policy-contracts.md](runtime-prompt-policy-contracts.md), and
runtime invariant coverage is tracked in
[runtime-invariant-coverage.md](runtime-invariant-coverage.md).

## Stable Consumer Rule

Host applications should depend on ports, config schema, event payloads, session
snapshots, request replay, tool definitions, and tool execution results. They
should not depend on internal file layout, prompt wording, private helper
functions, or display-only event labels.
