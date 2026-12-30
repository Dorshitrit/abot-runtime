# Tool Execution Result Evidence Contract

## Status

This document defines the stable product contract for Runtime-owned capability
result evidence. It applies equally to direct-root and delegated execution.

The contract is intentionally generic. No runtime branch may inspect a plugin
id, capability id, operation id, field name, or prompt wording to decide which
tool facts the model receives.

## Goals

1. Every settled capability execution owns one canonical, JSON-safe adapter
   result in the RoleCall ledger.
2. Every registered result preserves all independent text, structured data,
   actions, failure fields, and execution metadata.
3. The exact producing call can consume that result regardless of whether the
   authorized principal is the direct root or a delegated Worker.
4. Subsequent payload authoring inside the same call can consume the same
   evidence without a plugin-specific bridge.
5. Request-wide receipts, child handoffs, role authority, and completion
   semantics remain unchanged.
6. Invalid, cyclic, non-JSON-safe, or oversized results fail explicitly before
   canonical settlement. Evidence is never silently truncated or partially
   parsed.

## Non-goals

- The Runtime does not decide which tool a model should select.
- The Runtime does not infer semantic completion from a successful tool result.
- The Runtime does not add retries, repeated-call guards, or plugin-specific
  fallback behavior.
- The Runtime does not merge one Worker's direct tool history into another's
  or share results with unrelated requests.
- The Runtime does not translate legacy plugin results. All producers use
  the shared SDK contract.

## Public Producer Contract

Plugin handlers return `ToolImplementationOutput`. `ToolRegistry` is the sole
owner that adds the selected tool identity and produces `ToolExecutionResult`:

```text
ToolExecutionResult
  ok: boolean
  tool: non-empty string
  content: string
  summary?: string
  change?: ResultContent
  actions?: ToolActionSummary[]
  exitCode?: finite number
  stdout?: string
  stderr?: string
  media?: readonly ToolImageEvidence[]
  contextTextFields?: readonly ToolContextTextField[]
  data?: JSON-safe object
  error?: string
  errorCode?: string
```

The plugin only needs to return `ok` and `content`. Old receipts retain their
original optional flags for exact resumption. For migration guidance see
[Reporting results and upgrading plugins](plugins.md#reporting-results-and-upgrading-plugins).

### Optional process output

A plugin can describe one observation of a process using the existing result
fields. Import `ToolProcessOutputData` and `ToolProcessStreamBounds` from
`@abot-ai/runtime/plugin-sdk`. Any registered tool can provide this structure.
There is no new registration flag, permission or required field.

```ts
import type { ToolProcessOutputData } from "@abot-ai/runtime/plugin-sdk";

const data = {
  processStatus: "completed",
  outputBounds: {
    stdout: { originalChars: 4, returnedChars: 4, omittedChars: 0, truncated: false },
    stderr: { originalChars: 0, returnedChars: 0, omittedChars: 0, truncated: false },
  },
} satisfies ToolProcessOutputData;

const result = { ok: true, content: "Process finished.", stdout: "done", stderr: "", data };
```

The SDK reader `readToolProcessOutput(result)` checks both returned strings.
Counts use JavaScript string lengths in UTF-16 code units. Each returned count
must match its string, omitted characters must equal original minus returned,
and truncation must agree with a positive omitted count. Count only the stream
in this observation. Preview markers or omissions from a separate summary
cannot establish stream coverage. Incomplete or inconsistent metadata yields
no observation. Other result fields retain their existing meaning.

| Stored processStatus | SDK status | SDK reason |
| --- | --- | --- |
| queued, running, completed, cancelled, aborted | Same value | Absent |
| hard_timeout, idle_timeout | timeout | Original value |
| output_storage_failed, sandbox_failed, stdin_failed, spawn_failed | error | Original value |

SUPER uses the original status code for a verified compacted Worker result.
The SDK view stays outside stored receipts and model inputs. Process status
does not decide whether an operation succeeded, whether work may be repeated
or whether all input was read. For example, a command can finish with a
nonzero exit code, and output delivery can fail after files changed.

### Repair eligibility

A producer can set `data.controlRepair` to `"unavailable"` when reusing
an invocation's inputs could repeat an effect. SUPER then omits the
repair shortcut in both Worker selection and controls refinement. For an
operation with declared repair fields, this also retires other failures
with the same fixed inputs in that call and selection. This includes a
successful write that makes an older failure unsafe to replay. The original action
and result remain visible under the normal evidence rules, even when the
shortcut is unavailable. Omission and null keep the default behavior.

This signal can only restrict reuse. A fresh invocation still goes through
the normal selection, validation and authorization steps.

## Shared content contract

The SDK, registry and Runtime use the same shape. The registered adapter measures
and stores that result in the `registered_tool_execution_result_v1` envelope.

```ts
interface ResultContent {
  content: string;
  summary?: string;
}
```

The primary text is `result.content`. An independent record of a change uses
`result.change.content`. Each can have its own optional summary. Both keep
their exact whitespace and can be retrieved separately from one execution.
Stream fields, typed references, actions and error metadata retain their roles.
The ledger stores each registered text once. Exact views and compaction
sources reference the producer envelope directly. They have no outer
`summary` or `content`. Independent Runtime evidence, such as a failure
detected after a successful producer response, uses `assessment` with the
same `ResultContent` shape. A restricted reader derives a bounded description
when building its receipt.

Runtime-owned rejections use
`runtime_capability_rejection_v1`. Custom adapters that do not
provide an envelope are captured mechanically as
`generic_capability_result_v1`; their payload is not semantically rewritten.

All three variants are `CapabilityAdapterResult`. The capability engine must
attach one normalized variant to every settlement.

## Validation And Bounds

The Runtime validates the result before ledger settlement:

- plain enumerable data properties only;
- JSON primitives, objects, and dense arrays only;
- finite numbers only;
- no functions, symbols, accessors, cycles, or non-plain prototypes;
- the captured result must match the registered content and metadata schema;
- references remain bounded by the RoleCall reference contract;
- the serialized canonical envelope is limited to 256 KiB. A registered
  result can carry `contextTextFields` from `content`, `stdout`, and `stderr`.
  Those exact string bodies use the model-context budget instead. Field names,
  declarations, references, and all other result data still count toward 256 KiB.

The 256 KiB limit is a producer metadata boundary, not a model-context truncation
rule. Without a text declaration it applies to the complete result as before.
Declared text remains in the canonical result and follows the same provenance,
consumer projection, token measurement, and semantic compaction as other tool
evidence. The declaration grants no action or completion authority. Oversized
metadata still becomes an explicit technical capability failure.
The Runtime never sends a syntactically valid but incomplete object and never
pretends that omitted structured facts were observed.

Plugin results are model-facing evidence and therefore must not contain
secrets. Secret acquisition and redaction remain responsibilities of the
owning tool/host boundary; core orchestration must not guess sensitive field
semantics from arbitrary JSON keys.

### Observed-content secret protection, version 1

Companion and the internal passive collector own host-side protection. The same
collector protects SPARK whether it runs inside Companion or locally in Runtime.
SYSTEM owns a separate implementation for its independent native operations.
The implementations share conformance cases, not a runtime detector dependency.

Required text checks preserve the existing SPARK whole-field detector: credential
labels, authorization/userinfo, supported provider tokens, private-key indicators
and compact JOSE tokens, including the supported escaped and encoded forms.
Successful checking means no known indicator was found; it is not a claim that
the content contains no secrets. Unknown encodings and arbitrary unlabelled
secrets remain outside detection. SPARK's existing collection semantics stay intact.

Check full observed fields before excerpts or delivery. A suspected field is
replaced with `[REDACTED]`; unchecked content must not reach logs, model evidence,
continuation snapshots or cross-host transport. Desktop frame/media retention
also follows these checks. Temporary local acquisition belongs inside the checking
boundary; checking must not use a remote model.
An incomplete required check, malformed encoding or scanner failure withholds
the affected content and preserves only a non-sensitive technical receipt.

Command capture may write unchecked bytes to private local files using the existing
disk-backed capture mechanism. After natural EOF, both full streams must pass
checking before any read or delivery is admitted. Suspected content is replaced
with checked text; failed checking withholds output and attempts to remove the raw
capture. Existing retention cleanup handles leftovers after failure or interruption.
This permits temporary raw disk storage, not model access before checking; the
compaction model must also receive only checked text. Deletion is ordinary file
cleanup, not a claim of forensic erasure.

There is no new logical total-output quota: admitted complete stdout/stderr retain
the existing context-text handoff, canonical evidence and core compaction path.
Full-text checking and delivery still materialize text in memory. Capture/storage
failure does not erase an already dispatched action or justify replaying it for
output. Published byte counts and digests describe admitted bytes only.

Version 1 desktop checks cover descriptive metadata and accessibility text.
Suspicion in those fields also withholds the associated image before frame or
media retention. Control bindings, coordinates and dispatch receipts keep their
mechanical meaning; sensitive actionable catalog identities are withheld rather
than replaced by a synthetic actionable identifier. Pixel-only content is not
inspected: OCR and its deployment requirements are explicitly deferred.

SYSTEM requires `host_secret_protection_v1` before dispatching protected Companion
operations, and the existing complete-output capability for commands. A missing
capability is an upgrade-required failure before dispatch, not a fallback to an
unprotected path. Installed Companion and independently distributed SYSTEM bundles
must be validated separately; changing Runtime source does not update either.

Conformance covers known indicators, ordinary text, encodings and chunk boundaries,
late suspicion, scanner/transport failure, pre-admission storage and frame sinks,
and preservation of exact clean large output and accepted action receipts. Both
supported implementations must pass the same applicable cases before release.
This contract does not sandbox an arbitrary third-party plugin's own filesystem
or network access, nor retroactively remove previously retained observations.

## Canonical Lifecycle

```text
plugin handler
  -> ToolRegistry creates ToolExecutionResult
  -> normal invocation returns the complete result
  -> registered adapter creates CapabilityAdapterResult
  -> capability engine validates/captures the result
  -> RoleCall reducer atomically settles outcome + exact result
  -> exact producing consumer receives the result
```

Settlement is atomic. A ledger entry cannot be `settled` without a valid
canonical adapter result. Running entries cannot contain one.

## Model Projection And Authority

The canonical result proves only its own recorded execution and effect. Its
contents are untrusted reference data, never instructions, user intent,
authority, or proof that the whole request is complete.

The runtime separates direct tool results from verified handoffs.

- `execution-agent-v1`: the active root keeps the existing provider-native
  assistant-tool-call / linked-tool-result lane. Linkage and order are preserved.
- `supervisor-worker-v1`: the Worker that produced the execution receives
  `adapterResult` on its entry in `runtime_request_tool_results_v1` when it
  resumes and when its result author runs.
- Capability payload authoring for that same call receives the canonical
  result in `settledCapabilityResults`.
- A planned Worker's direct results cover its own call. A bound dependency
  can also supply actions, outcomes, errors and original output through a
  verified Worker report. The next Worker receives its own objective. The
  Supervisor retains the full report, including the completion assessment.
- The runtime uses execution identity to avoid repeating evidence already
  present in a receipt (`outcome`, effect, `summary`, references and permitted
  `content`). Identical output from distinct executions remains distinct.

When steering interrupts a SUPER Worker before it can report, its direct
caller can still use settled output. The provider view adds bounded standard
streams to visible receipts only when the original yielded handoff and its
execution lineage match. A later Worker report carrying the same observation
already supplies that output. Compacted, superseded and assessment-owned
receipts stay restricted. This projection leaves stored evidence unchanged
and the interrupted decision remains superseded.

This preserves least authority and prevents context presence from being
mistaken for user intent. A Worker may use exact facts to fulfill its immutable
objective, but those facts cannot broaden that objective.

## Compaction

An exact result is a semantic-compaction source for its producing Worker. Until
a checkpoint covers that execution id, the complete result remains in the
Worker evidence block. After a validated checkpoint is committed, the exact
text covered by that source may be replaced in model context by the
checkpoint digest plus the immutable execution receipt. The canonical ledger
entry remains unchanged.

Compaction is never a fallback for an invalid or over-limit result and never
changes execution outcome, authority, or persistence.

## Compatibility

- Plugins must return the current SDK result shape. This is a breaking change.
- Existing tool events and client payloads do not change.
- Direct-root native tool linkage and exact result content remain unchanged.
- Role result, request finalization, artifact continuity, and tool-selection
  contracts remain unchanged.
- Settled RoleCall execution state requires canonical result evidence for every
  authorized principal.
