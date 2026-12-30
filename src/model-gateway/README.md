# Model Gateway

`model-gateway` owns model invocation transport and provider mapping. Runtime
callers provide intent such as `modelStep`, `agentMode`, `modelOverride`, and
later `modelPreference`; the gateway resolves that intent to a provider payload.

Model selection precedence is:

1. configured `modelPolicy` only when
   `modelPolicy.defaults.overrideClientPreference` is `true`
2. client `modelPreference`
3. configured `modelPolicy.defaults.steps`, runtime role defaults, and the
   configured global `profileId`

`agentMode` is an effort/reasoning signal (`fast`, `reasoning`, `deep`), not a
public config key for model routing. Host apps should route models through
profiles, roles, exact `modelStep` entries, or the request `modelPreference`.
An explicit `modelOverride` changes only the concrete provider model on the
selected configured profile; it never invents a provider or profile. At least
one provider and profile must be configured, and resolution fails explicitly
when no valid configured profile can be selected.

Runtime roles derived from `modelStep` come from the shared model invocation
step registry. The gateway should not maintain its own step-prefix taxonomy.
When adding an internal model call, register its step metadata in
`src/shared/model-step-registry-data.json`; then gateway policy can resolve the
role/lane through shared lookup code.

`invocation-profile-policy.ts` is the shared selection boundary for step, role,
default, and client-preference profile precedence. Provider invocation and
runtime capability checks should use this resolver instead of reimplementing
profile selection.

Profiles may declare provider, generation, and context policy:

```json
{
  "providers": {
    "openai": {
      "type": "openai",
      "apiKeyEnv": "OPENAI_API_KEY"
    }
  },
  "profiles": {
    "default": {
      "provider": "openai",
      "model": "replace-with-model-id",
      "contextWindowTokens": 128000,
      "generation": {
        "reasoningEffort": "medium"
      },
      "context": {
        "formatTokenAccounting": {
          "mode": "estimate",
          "fixedOverheadTokens": 0
        }
      }
    }
  }
}
```

Every materialized model profile must declare `contextWindowTokens` at the
profile root. It is the physical context-window capacity used for admission and
provider projection; invocation profiles and calibration slots cannot override
it.

`formatTokenAccounting` is provider-neutral. Omission defaults to `estimate`
with zero fixed overhead. `none` disables all format-token charges for a
transport that does not inject the structured schema. In `estimate` mode,
`fixedOverheadTokens` adds a non-negative transport-specific charge only when
a structured format is present.

Model profiles may define `calibration` slots for semantic runtime steps. The
request-runner config maps each `modelStep` id to a slot id; the gateway then
applies the selected model's own `generation`, `context`, `format`, or short
slot-specific `instructions` overlay without changing the provider/model
definition:

```json
{
  "profiles": {
    "default": {
      "model": "replace-with-model-id",
      "contextWindowTokens": 128000,
      "calibration": {
        "supervisor.decision": {
          "format": "json",
          "instructions": [
            "Choose the next delegated role or respond to the user."
          ]
        }
      }
    }
  },
  "defaults": {
    "steps": {
      "supervisor.decision": "supervisor.decision"
    }
  }
}
```

Legacy invocation profiles remain supported. They reference a model profile and
may override per-invocation `generation`, `context`, or `format`:

```json
{
  "invocationProfiles": {
    "transition-json": {
      "profileId": "default",
      "generation": {
        "temperature": 0.2
      },
      "format": "json"
    }
  },
  "defaults": {
    "steps": {
      "supervisor.decision": "transition-json"
    }
  }
}
```

If a `steps`, `roles`, or `profileId` value matches an invocation profile id,
the gateway applies that legacy invocation overlay. If a `steps` value does not
match an invocation profile or model profile id, it is treated as a calibration
slot on the selected model profile.

Provider-specific request builders translate only the shared controls that the
transport owns. `ResolvedModelInvocation.think` is exact: an adapter must map
`none` to its native disabled form; only `undefined` permits initial omission.
The OpenAI adapter may fall back to the provider default after an explicit
unsupported-effort rejection, as described below. Generic controls under
`generation.parameters` support explicit omission, inheritance and values;
`max_output_tokens` is an optional total output cap. Missing generic controls
use the provider defaults described here. Ollama maps
`temperature` and `topP` to `options`. By default, it supplies a finite
`num_predict` from the physical context remaining after estimating the final
projected provider input. No model step or reasoning mode adds an automatic
2,048-token limit; reasoning and visible output share the provider allowance.
A strict JSON schema never lowers this allowance: schema shape does not bound
legal JSON whitespace or serialized escaping and therefore cannot establish a
safe provider token ceiling. Schema projection and validation remain unchanged.
An explicit positive `OLLAMA_NUM_PREDICT` overrides provider-native
`options.num_predict`, which overrides the calculated default for every model
step, including decisions. Explicit overrides retain provider-native semantics
and are not clamped to the estimated remainder. Ollama maps the
profile's effective `contextWindowTokens` to `options.num_ctx` on every chat
and raw request. A configured
`options.num_ctx` may select a lower stable allocation, but calibration cannot
change either the declared physical capacity or that allocation.
`outputReserveTokens` is runner-owned input headroom only; it is never
forwarded as a provider output-token cap.
`models.providers.<id>.keepAlive` configures Ollama `keep_alive`. OpenAI uses
the Responses API and reads the API key from the configured env var.
Set `apiKeyEnv` to an environment variable name such as `OPENAI_API_KEY`, not
to the API key value.
New external-provider profiles do not inherit Ollama sampling defaults.
`supportsThinking` declares support for explicit reasoning controls; it is not
the user's reasoning preference. An omitted declaration does not disable reasoning.
llama.cpp may also configure `generation.reasoningBudgetByMode` with non-negative
`fast`, `reasoning` and `deep` token limits. A matching main-lane mode limit
overrides the generic budget. Zero disables thinking; a positive mode limit enables
it, including for Low. Explicit invocation/request controls remain authoritative. Utility steps ignore the map.
Generation overlays replace the complete map; `{}` removes inherited mappings.
Manual token budgets and server-default preferences preserve a positive effective
effort; they enable `medium` only when the ordinary effort is `none`. Explicit
request Off and invocation effort overrides retain their existing precedence.
A selected token budget of `0` is equivalent to Off without changing the stored
effort. An explicit positive invocation effort still overrides Off and drops the
zero limit. llama.cpp receives `reasoning_effort: none`, `enable_thinking: false`
and `reasoning_budget_tokens: 0` for disabled reasoning.
`agentMode`, `reasoningOverride`, and calibrated `generation.reasoningEffort`
select the requested effort. Without declared control support, the adapter leaves
reasoning to the provider rather than claiming that it disabled it.
A registered model step may declare `defaultReasoningEffort`. The gateway applies
it over the selected profile's general generation, and only when no invocation
profile or calibration slot configured for that exact step sets a reasoning
effort or budget. A role, default or client selection is general and does not
replace it; `reasoningOverride` does. It is skipped when the profile omits the
effort control or when the matching parameter profile cannot disable thinking.
`super.compact.whole_source` declares `none`.
For OpenAI profiles with declared reasoning controls, the gateway sends the resolved
`reasoning.effort`. The transport's conservative compatibility rule omits
`temperature`/`top_p` while reasoning is active. A matching parameter profile may
declare compatible effort values; the UI and payload share that rule. Model
constraints restrict transport capabilities and cannot widen its supported ranges.
Known profiles that cannot disable thinking suppress `none` and zero thinking
budgets with a warning, including request and repair overrides. Stored preferences
are preserved. New Off controls require a profile that declares this capability;
legacy settings without a matching profile keep their previous behavior.
OpenAI's `max_output_tokens` counts both reasoning and visible output. Its computed
default is the smaller of the declared model output ceiling and the context remaining
after the complete projected input and runner safety reserve. The adapter reuses a
matching input-token measurement; otherwise it estimates the envelope without an
extra provider request. Provider capability data declares ceilings by exact model ID:
[`gpt-6-luna` supports 128,000 output tokens](https://developers.openai.com/api/docs/models/gpt-6-luna).
A matching parameter profile's `constraints.max_output_tokens.max` can supply or
narrow the ceiling. Explicit values, explicit omission and inherited recommendations
retain their existing precedence and validation. A computed cap that conflicts with
preserved controls is omitted. Models without a declared ceiling retain the existing
omission and provider behavior. Older policies without `outputSafetyReserveTokens`
use a zero safety reserve. LOW (wire value `fast`), REASONING and DEEP select reasoning
effort without adding a mode-specific output cap. The input context guard and
configured sampling controls retain their existing semantics. This policy does not
discover model capabilities or assume support for a particular effort level.
If the OpenAI Responses API rejects the request
with HTTP 400, `type: invalid_request_error`, `param: reasoning.effort`, and
`code: unsupported_value` or `unsupported_parameter`, the adapter retries once
without the effort override. The provider selects its own default; no model names
or guessed effort mappings are involved. Sampling controls are also omitted on
this retry because they may be incompatible with the provider's default reasoning.
The rule applies to input-token counting, chat and raw responses. It does not
retry authentication failures, rate limits, timeouts, other parameter errors or
accepted streams. A second rejection is returned normally. ChatGPT account
transport and other providers retain their existing behavior.
The `reasoning.provider_default` diagnostic records the requested effort and
agent mode without prompt content. Fallback does not rewrite the user's saved
preference or create an inferred model-capability cache.

OpenAI API profiles can request provider reasoning summaries with an explicit
profile option.

In the Web UI, open **Models**, select the OpenAI API profile, and choose
**Reasoning summary** under **Model defaults**: **Off**, **Auto**, **Concise**
or **Detailed**. Click **Save**, then **Apply & restart** while the Runtime is idle.
The same per-model choice is available in **Add model** and the initial setup
connection form. New models start with **Off**; the setup review shows the choice
before saving it with the model configuration.
Off saves `null` without changing reasoning effort or unrelated model options.
The setting remains saved when another provider is selected, but is only displayed
and applied for OpenAI API. Setup edits that omit the field preserve its saved value.

The equivalent profile configuration is:

```json
{
  "options": { "reasoningSummary": "auto" }
}
```

Supported option values are `auto`, `concise` and `detailed`; omission or `null`
leaves summaries disabled. Other values fail as configuration errors. This is an
operator declaration that the selected API model supports the requested summary
mode, independent of `supportsThinking`, which only describes effort controls.
An effective effort of `none` suppresses the summary without enabling reasoning.
Without an explicit effort, the option requests a summary while preserving the
provider's default effort. Input-token counting omits the summary option.

Summary deltas use the existing `thinking` channel, separately from answer text,
structured decisions and native function arguments. Summary completion does not
complete the model response or authorize execution. No extra summarization call
is made, and user-interaction messages keep their existing meaning. The option
applies only to the `openai` API adapter; ChatGPT sign-in, Ollama and llama.cpp
retain their existing behavior. Unsupported provider summary modes are returned
as provider errors; effort compatibility fallback does not infer summary support.

For `capability.controls`, `execution.decision` and `context.compact` requests with an object JSON
schema, OpenAI receives one forced native function with that schema as its
parameters and parallel calls disabled. This carries the existing EA decision,
EA/SUPER controls or semantic-compaction envelope;
it does not expose tool handlers or grant execution authority. Only one matching
call from a completed response supplies its exact arguments to the existing
Runtime validators, decision parser, frozen-control merge and checkpoint validation as applicable.
No extra model invocation or decision is added. Canonical native tool history
retains its call/result identities and arguments. Commentary and argument deltas
remain provisional. Missing, duplicate, mismatched or malformed calls fail
explicitly; a truncated response,
EOF or `[DONE]` without a completed response cannot authorize execution.
Token counting includes the same function declaration as generation. Request
messages, reasoning, timeouts, retries, capability permissions and continuation
history keep their existing contracts. Non-schema gateway requests and other
steps retain their existing formatting. This transport is shared by Windows,
WSL, Linux and macOS; it does not depend on the host or a particular model name.

For structured OpenAI responses and `tool_payload.raw` content authoring, message
selection uses the provider's `phase` metadata and item identity. Only the selected
`final_answer` enters the decision validators or tool payload consumer; commentary
cannot become file content. Plain payload authoring keeps its plain-text provider
format, and existing tool validators still validate the selected bytes.
Final-answer deltas stream as soon as their phase is known. Text
without phase metadata waits for item or response metadata; if no phase is
provided anywhere, the first text message retains its legacy meaning. A response
must complete before its text can be accepted as a decision or tool payload; EOF
or `[DONE]` alone fails explicitly, even if the collected content is valid. Additional
messages are never concatenated into a decision or tool payload. A phase-labelled
response without `final_answer` reports an explicit stream error. This rule is
independent of reasoning effort and model name. Other unstructured text steps
keep their existing streaming behavior. Raw provider I/O retains preambles;
bounded selection diagnostics identify the chosen and ignored messages without
copying their text. No extra model call or JSON repair is introduced here.

Each `/chat` or `/raw` call writes `model.invocation.resolved` to the runtime
debug log with the selected `profileId`, `provider`, concrete provider `model`,
and reasoning level. This is the authoritative log event for identifying which
model handled a request. Completed Ollama calls also write
`ollama.invocation.timing` internally with the effective `numCtx` and provider
load, prompt-evaluation, evaluation, total, and remaining durations. These
diagnostics do not enter the client event contract.

The HTTP gateway binds each `/chat` and `/raw` invocation to the lifetime of
its downstream client connection. A premature disconnect aborts the provider
fetch capability already injected into every adapter. If an adapter supplies
an additional fetch signal, the gateway composes it instead of replacing it.
Runtime timeouts, client cancellation, and other existing disconnect sources
therefore stop provider generation without changing the public adapter
contract.

If a provider stream throws after `/chat` has emitted an event, the gateway
ends that NDJSON response with an `error` event instead of attempting a second
HTTP response. The client rejects the partial answer; no success `done` event
is synthesized. Failures before the first event retain the existing HTTP error
response, and downstream cancellation remains silent.

Ollama streams also emit bounded internal `ollama.stream.progress` diagnostics
at exponentially increasing output sizes and one `ollama.stream.terminated`
summary. They record the effective `numPredict`, output-lane character counts,
elapsed time, and numeric repeated-suffix evidence without copying generated
text into the compact debug log. OpenAI emits the corresponding termination
summary. Cancellation propagation uses `provider.abort.requested` and
`provider.abort.propagated`. None of these diagnostics enter client events or
change provider-stream behavior.

The OpenAI HTTP response body ends locally when the existing normalizer accepts
`response.completed`, `response.incomplete`, `response.failed`, `error`, or `[DONE]`. This boundary
precedes tracing clones, so chat, raw collection and trace readers all finish
without waiting for the provider to close its connection. The upstream reader
is cancelled and released; asynchronous transport cleanup cannot delay the
accepted result. The trace retains received bytes through the chunk containing
the terminal frame. Message/item completion is not response completion. The
same SSE data framing serves lifetime detection and output decoding, including
LF, CRLF, CR, split UTF-8 and multiline data. EOF or `[DONE]` without
`response.completed` fails for ordinary text as well as structured decisions,
native function output and tool payloads. Explicit max-output-token handling
remains unchanged. Provider refusal events and refusal output parts terminate
with a distinct error before runtime format validation, so a refusal never
becomes an empty answer or triggers a format-repair invocation.

OpenAI usage preserves optional cache-write input counts and their 30-minute /
12-hour breakdown. Invalid optional counts are omitted; absent data is not
invented. Invocation metrics retain `uncachedInputTokens` as all non-read input
for compatibility and add `ordinaryInputTokens` when explicit cache-read and
cache-write counts are available. The metrics retain write counts for pricing
analysis without embedding model prices or treating cache writes as ordinary input.

OpenAI API profiles can opt EA decisions into stable-prefix caching with
`options.prompt_cache_options: { "mode": "implicit" }`. Enable this only for
models that support explicit prompt-cache breakpoints (GPT-5.6 and later).
With the option disabled, EA uses ordinary message ordering and its original
live decision schema. With it enabled, invariant instructions and the group
registry precede history and chronological tool evidence. The runtime selects
only the instructions applicable to this invocation and includes them as
trusted system guidance in the suffix, alongside time, memory, selected
capability catalogs and activation state in their respective roles.

The provider schema follows the opened capability groups and the live offer
for presentation, working directory, work plans, recall, direct answers and
audit. A change to one of these offers can change the schema and cache prefix.
Within an equivalent offer the schema is deterministic. Remaining execution
counts, eligible evidence IDs and other request-local limits are checked again
by the runtime before execution. A stable batch schema or a capability in an
opened group does not authorize using it after the budget is exhausted.

The provider request places an explicit breakpoint before the changing suffix.
After admission, including compaction, the breakpoint requires the original
message anchor to survive. Repair guidance follows the existing input when that
anchor survives and retains its system role. Changes to instructions, schemas,
model settings or compacted evidence can still cause a cache miss. Provider
cache reuse and latency improvements are not guaranteed. See the
[OpenAI prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching)
for supported models and cache-write behavior.

Runtime conversation calls carry a deterministic opaque `prompt_cache_key`
derived from the persisted session identity. It stays stable across requests,
steps, retries and approval restoration. Sessionless utility calls omit it;
provider token-count payloads omit it without changing their measurement binding.
On newer OpenAI models the key separates cache accounting; it does not repair
an unstable rendered prefix. Other provider payloads receive no OpenAI cache key.

Full provider I/O is written separately to
`.runtime/shared/logs/model-io.jsonl`. A `provider.request` entry contains the
exact provider payload after calibration instructions, message projection,
schema projection, and generation/context options have been applied. Its
matching `provider.response` entry contains readable assembled model output in
`response.decoded.text` and `response.decoded.thinking`, plus usage when the
provider reports it. The exact raw provider response remains available in
`response.body`. If a provider decoder raises an error,
`response.decodeError` records it without discarding that raw evidence. Both
entries share a unique `invocationId` as well as the runtime `requestId` and
`modelStep`. Provider credentials are deliberately excluded because they are
transport secrets, not model-visible input.

Response traces also record bounded stream diagnostics: time to headers and first/
last chunk, bytes received, SSE event counts, and the last 32 event types with
arrival times. A failed capture emits `provider.failure` with stage
`response.capture` and the same `response.stream` diagnostics. Its response
retains two bounded excerpts of the received raw bytes:

- `response.partialBodyPrefix`: the first at most 16 KiB. `partialBodyPrefixBytes`
  counts retained source bytes; `partialBodyPrefixTruncated` is true when
  `response.stream.bytesReceived` exceeds that count.
- `response.partialBody`: the last at most 16 KiB, preserving the existing tail
  contract. `partialBodyBytes` counts its retained source bytes; `bodyTruncated`
  is true when `response.stream.bytesReceived` exceeds that count.

The excerpts may overlap; when at most 16 KiB arrived, they contain the same
received bytes and both truncation flags are false. Those flags describe excerpt
bounds, not whether the provider completed its response. A failure before any
bytes arrive records empty excerpts, zero byte counts, and false flags.
Each excerpt is decoded as UTF-8 and may start or end inside a character or SSE
event; byte counts refer to source bytes before decoding, including any split
character rendered as a replacement character. These are diagnostic fragments,
never a completed model result or two pieces to concatenate into one result.
Successful responses retain their existing complete body and decoded output.
These records follow the existing logging and content-privacy gates and do not
change model output selection, timeouts, or retries.

SSE diagnostics count data-bearing frames only. The last explicit `event` field
wins (including an empty field, which means `message`). Without an explicit
event field, a complete newline-joined data payload supplies its JSON `type`
or the `[DONE]` marker; otherwise the type is `message`. Field values preserve
whitespace except for the protocol's optional single ASCII space after `:`.
Type names retain at most 128 characters. Lines and accumulated frame data each
retain at most 32,768 characters; oversized event lines still replace the prior
type using their retained prefix. Truncated data is never parsed as complete
JSON. `oversizedLineCount` reports dropped line suffixes; a frame exceeding the
aggregate data bound still counts, using its explicit type or `message`.
A raw capture failure is logged without waiting for the diagnostic decoder.

The full trace follows `logging.enabled` and uses the same
`logging.rotation` limits as the runtime debug logs, but has its own file and
write queue. `MODEL_GATEWAY_MODEL_IO_TRACE_FILE` may override its path. The
trace can contain complete prompts, conversation history, schemas, tool
observations, and image payloads; treat the bounded files as sensitive runtime
state.

## Provider failure messages

The built-in adapters classify rejections for chat, raw generation and supported
input-token counts. They keep HTTP diagnostics separate from a bounded set of
presentation facts. A recognized code can distinguish a quota problem from a
rate limit. Unknown responses use the status without quoting upstream text.
The gateway builds the presentation header itself. Recognized streaming
rejections use the internal error frame when the response has already started.
A connection failure or stream error carries no invented upstream HTTP status.

The client attaches the safe message to the existing error. SUPER and EA use
that message for the failed reply and its saved history. Cancellation, context
overflow, retry decisions and tool-media privacy retain their existing owners.

## Provider adapters

Provider protocols are isolated behind `ModelProviderAdapter`. Gateway routing,
profile selection, HTTP endpoints, and tracing do not branch on provider names.
An adapter owns its authentication, request projection, response collection,
streaming semantics, diagnostics, and capability declaration. A host can append
adapters to the built-in Ollama/OpenAI registry:

```ts
import {
  createModelGatewayServer,
  type ModelProviderAdapter,
} from "@abot-ai/runtime/model-gateway";

const provider: ModelProviderAdapter = {
  type: "my-provider",
  supportsImageInput: false,
  async invoke({ endpoint, invocation }) {
    return endpoint === "chat"
      ? {
          kind: "chat",
          async stream(events) {
            events.emit({ type: "content", text: "..." });
            events.emit({ type: "done", done: true, doneReason: "stop" });
          },
        }
      : { kind: "raw", body: { text: "...", model: invocation.model } };
  },
};

createModelGatewayServer({ additionalProviderAdapters: [provider] });
```

The corresponding runtime config uses the adapter's `type` and may carry
adapter-owned JSON-safe values in `settings`. Unknown adapter ids fail
explicitly; they never fall back to Ollama or OpenAI.

Adapters may also expose the optional `countInputTokens` capability. The
gateway publishes it through `POST /input-tokens` and returns the count together
with the resolved profile, provider, model, and context-window binding. The
OpenAI adapter uses the official Responses input-token endpoint. Providers that
do not implement the capability remain on the runtime's existing estimator
path; in particular, Phase 1 does not change Ollama requests or payloads.

Input-token failures emit an internal `input_tokens.request.failed` diagnostic
at the client and gateway boundaries. It records the request/model-step binding,
failure phase, elapsed time, numeric input shape and any upstream HTTP status or
bounded request ID. Nested transport failures retain only error types and
allowlisted codes (including aggregate connection errors). Prompt text, schemas,
headers, response bodies, error messages and stacks are excluded.

If the native token-count connection resets (`ECONNRESET`) before response
headers arrive, the gateway retries the same serialized count once under the
original abort signal. The retry applies only to that count. The internal
`input_tokens.transport_retry` event records whether the retry received headers
or failed.

## Source layout

The files at the package root are stable public entry points and compatibility
facades. Implementation ownership is grouped by topic:

- `client/`: `/chat`, `/raw`, and `/input-tokens` transports, message
  projection, stream consumption, invocation metrics, and client options.
- `server/`: HTTP routing, request validation, provider invocation, abort
  propagation, administration endpoints, and response mapping.
- `policy/`: profile selection, invocation overlays, model resolution, and the
  public model registry.
- `providers/`: the provider contract and registry plus isolated `ollama/` and
  `openai/` protocol implementations.
- `protocol/`: provider-neutral message and usage contracts.
- `structured-output/`: format validation and provider projections.
- `observability/`: model I/O tracing, provider traces, and context-window
  guards.

Tests live beside the implementation area they protect. Provider-specific
code must stay below its provider directory; package-root facades must not
accumulate implementation logic.

Keep orchestration decisions in `src/runtime`. Keep provider names, options,
thinking support, and model-profile selection in this layer.

Structured decision repair carries the attempt-local `structuredOutputRepair`
marker only after the owning parser rejects a complete response and the runtime
detects invalid JSON or a known schema violation. Schema-valid domain rejections
keep ordinary repair. The marker never enters conversation history or saved
preferences and does not add a retry. For an Ollama chat repair with a projected
schema and explicitly active thinking, the adapter sends `think: false` for that
attempt only if the matched parameter profile permits disabling thinking (or
there is no matched declaration). Initial calls, raw generation and other
providers retain their settings.
This compatibility fallback trades reasoning for format enforcement on the repair
only. The original parser still decides acceptance. Projection diagnostics record
requested/effective thinking and the override reason without copying model output.

After a schema violation the owning step may also offer that one repair attempt
subsets of its schema, most complete first (`enforceableSubsets`). The format's
own schema is not replaced, so a provider that already enforces it sends the
same request as for any other repair. The Execution Agent narrows its repair
to the rejected choice. When no choice can be read, it offers a complete
decision first and keeps selections without controls as the smaller option.
A rejected batch offers its named capabilities as a batch and as single calls,
then the batch alone, then its first capability. Enforced repair schemas
represent a batch as a required first entry and a nonempty remainder.
The parser restores the original order before validating the whole batch.

An Anthropic adapter sends the first subset that fits the documented
structured-output limits as the enforced response format
(`output_config.format`) with no tool, so the model can neither answer in text
nor return other fields. The bounds the provider documents as unsupported
(numeric ranges, string lengths, `minItems` above 1) are removed from its copy;
each removal is diagnosed and the parser still validates the original. When no
subset fits, the request keeps the tool and the full schema. A subset the
provider refuses is resent once on the unenforced tool and passed over from
then on, like a refused strict tool.
