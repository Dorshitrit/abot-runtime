# Configuration

The default runtime host reads configuration in this order:

1. built-in defaults
2. `runtime.config.json`, or the file named by `LLM_RUNTIME_CONFIG_FILE`
3. supported environment variables

For local development, prefer:

```bash
npm run init -- --provider ollama --model <model-id>
```

`local/runtime.config.json` is ignored by git. Keep machine-specific URLs,
local paths, and profile choices there. The provider, concrete model id, and
default profile are required configuration; the runtime does not supply a
built-in model choice.

## Web UI history pages

`webUi.pageSize` controls the number of sessions or messages loaded per page in
ordinary conversations and SPARK. It defaults to `20` and accepts a positive integer:

```json
{ "webUi": { "pageSize": 20 } }
```

The Web UI loads more sessions while scrolling down and older messages while
scrolling up. Message activity travels with the corresponding message page.
Read state and active requests remain independent of the displayed page.
Pagination does not truncate model history or change the session file format;
opening a conversation still reads its canonical JSON file before projecting a page.

## Secrets

Do not put secret values in JSON config. Store them in `.env`, service
environment, CI secrets, or the host secret manager.

Common environment variables:

```bash
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
BRAVE_SEARCH_API_KEY=
AGENT_BRIDGE_TOKEN=
LLM_RUNTIME_CONFIG_FILE=local/runtime.config.json
```

`BRAVE_SEARCH_API_KEY` is optional. The bundled Web plugin always exposes
`web_fetch` and `web_search`. A non-empty key selects Brave Search; without one,
`web_search` uses Light search over a limited catalog of public Hebrew and
English sources. Light reads those sources directly without an external search
engine. A failing configured key does not silently switch providers. The key
never belongs in runtime JSON or a plugin manifest.

Light uses the Web plugin's defaults and an in-memory cache; no background
crawler or separate service is installed. See
[Known Limitations](known-limitations.md#web-search) for its coverage and limits.

Provider configs should reference env var names:

```json
{
  "models": {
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
        "capabilities": {
          "inputModalities": ["text", "image"],
          "outputModalities": ["text"]
        }
      }
    }
  }
}
```

Ollama, OpenAI, Anthropic and llama.cpp adapters are included. See [llama.cpp setup and reasoning budgets](llamacpp.md). A host may register another adapter
through `@abot-ai/runtime/model-gateway`; its config uses that adapter's `type` and
may place adapter-owned JSON-safe values under `settings`. Merely naming an
unknown type never selects a fallback provider.

### Anthropic API

The `anthropic` adapter calls the Anthropic Messages API. Add it in GUI setup
(first-run onboarding or **Models → Add model**), with the setup commands, or
by editing the config file:

```bash
npx abot init --provider anthropic --model claude-haiku-5-5 --prompt-cache true
npx abot add-model --profile claude --provider anthropic --model claude-opus-5-5
```

Setup stores the key under `ANTHROPIC_API_KEY` in `.env` (a connection added
later in GUI setup gets its own key name) and writes a 200,000-token context
window by default. The models accept more, but every step is billed for its
whole input until compaction, so raise it deliberately. GUI setup can list the
supported models your API key can use before you choose one.

```json
{
  "models": {
    "providers": {
      "anthropic": {
        "type": "anthropic",
        "apiKeyEnv": "ANTHROPIC_API_KEY"
      }
    },
    "profiles": {
      "claude": {
        "provider": "anthropic",
        "model": "claude-opus-5-5",
        "contextWindowTokens": 1000000,
        "supportsThinking": true,
        "capabilities": {
          "inputModalities": ["text", "image"],
          "outputModalities": ["text"]
        }
      }
    }
  }
}
```

Current limits of this adapter:

- Supported models: `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`
  and `claude-fable-5-2`. Any other model id fails before a request is sent.
- `temperature` and `top_p` are not sent; these models reject them. Reasoning
  depth follows the profile's reasoning effort (`low`, `medium`, `high`,
  `xhigh`); other values leave the provider default in place.
- Structured output is carried as the input of one declared tool, and ABot
  validates the result itself. The provider cannot force that call, so a
  response that names another tool, answers in text or makes several calls is
  not an error of the adapter: what the model wrote goes through the same
  validation and correction as any other output. When a schema asks for
  enforcement and fits the provider's documented limits, the provider enforces
  it too (`strict`); the copy it receives has no `maxItems`, which the provider
  rejects. Other schemas travel unchanged and unenforced. If the provider refuses an enforced request,
  the adapter resends it once without enforcement and stops asking for that
  tool until the gateway restarts. The grammar-enforced JSON format
  (`output_config.format`) is used for one case: correcting an Execution Agent
  decision that broke its schema. That correction offers only what the rejected
  decision chose, and the provider enforces it as the response, so the model
  cannot answer in text or with other fields. When that offer is over the
  provider's limits, as a batch of many capabilities can be, a smaller one is
  enforced instead: the batch alone, then its first capability. Bounds the
  provider does not support (numeric ranges, text lengths, more than one
  required item) are left out of its copy and checked by ABot. A schema the
  provider refuses falls back to the tool as above.
- Prompt caching is opt-in, with the same setting as OpenAI API profiles
  (`--prompt-cache true`, or **Optimize prompt caching** in GUI setup). It
  applies to Execution Agent decisions: the tool definition, the system prompt
  and the stable conversation prefix are cached. Without it each request is
  billed for its full input.
- A response whose connection drops mid-stream is retried once by the runtime.
  Apart from the enforced-schema resend above, any other failed or overloaded
  request is reported as an error; the adapter does not switch models.
- Anthropic has no embeddings endpoint, so long-term memory needs a separate
  embedding provider.

GUI setup, `abot init`, and `abot add-model` leave unspecified sampling controls
to the provider. Existing profiles retain their saved settings, including values
written by older setup versions. Model recommendations are opt-in through
**Inherit** or **Apply recommended** in the Models editor.

Anthropic API profiles use the same setting; see [Anthropic API](#anthropic-api).

For OpenAI API models that support explicit cache boundaries (GPT-5.6+ or a
compatible model), **Optimize prompt caching** is available in initial setup,
Add Model, and the Models configuration editor. The optimization applies only
to Execution Agent decisions (`execution.decision`). It is unchecked by default;
unchecked keeps the provider's ordinary caching behavior. Enable it only when
the selected model supports the feature. It does not change the context window,
output budget, or cache retention time.

The equivalent setup flag works for both initialization and model addition:

```bash
npx abot init --provider openai --model <model-id> --prompt-cache true
npx abot add-model --profile <profile-id> --provider openai --model <model-id> --prompt-cache true
```

For a source checkout, use `npm run init --` or `npm run add-model --` with the
same arguments. Omit the flag or use `--prompt-cache false` to keep provider
defaults for a new profile. The choice is saved on the model profile as:

```json
{
  "options": {
    "prompt_cache_options": { "mode": "implicit" }
  }
}
```

Turning the option off removes only `prompt_cache_options`; other model options
are preserved. Changing the profile to a provider type other than OpenAI API
also clears this option. Apply the saved configuration and restart through the
existing configuration flow. Continue with ChatGPT, Ollama and llama.cpp do
not expose this option.

The setup commands recommend the Execution Agent policy for OpenAI profiles
and write it automatically to the generated model config:

```json
{
  "provider": "openai",
  "model": "replace-with-model-id",
  "contextWindowTokens": 128000,
  "execution": {
    "policy": "execution-agent-v1"
  }
}
```

Use the same block when configuring an OpenAI model profile manually. Other
providers are not implicitly assigned this policy by the initializer.

## Passive Long-Term Memory

Passive cross-session memory is opt-in. The default is equivalent to:

```json
{
  "longTermMemory": {
    "enabled": false,
    "emitClientEvents": false
  }
}
```

Enable it through the shared Web UI or CLI onboarding flow whenever possible:

```bash
npm run memory -- enable --provider <provider-id> --model <embedding-model-id>
```

The flow creates a dedicated `models.embeddingProfiles` entry, performs a real
embedding probe, validates the full config, and then atomically enables
`longTermMemory`. A manual equivalent is:

```json
{
  "models": {
    "embeddingProfiles": {
      "memory-embedding": {
        "provider": "ollama",
        "model": "<embedding-model-id>"
      }
    }
  },
  "longTermMemory": {
    "enabled": true,
    "emitClientEvents": false,
    "embeddingProfileId": "memory-embedding"
  }
}
```

The referenced provider must already exist under `models.providers`. Embedding
profiles accept `provider`, `model`, optional `label`, and optional JSON-safe
`options`. Generation, reasoning, context-window, and output-budget fields are
rejected because embedding and response-generation profiles have different
contracts.

`emitClientEvents` exposes bounded lifecycle status and counts, never memory
content or vectors. See [Passive Long-Term Memory](long-term-memory.md) for
storage, privacy, retrieval, and management behavior.

## Paths

`environment.paths.runtimeDir` is the generated runtime state base. A named
environment profile without its own `paths.runtimeDir` uses
`<base>/environments/<sha256(profileId)>`. The stable profile ID determines that
directory; changing models or adding another profile does not move its state.
`LLM_RUNTIME_DIR` takes precedence over profile paths and acts as the shared base
when a profile is selected. Without a selected profile, the existing runtime
directory layout is unchanged.

An explicit `environment.profiles.<id>.paths.runtimeDir` is already a final
environment directory and is preserved when there is no `LLM_RUNTIME_DIR`
override. Explicit session, attachment and trace path overrides also remain
final paths. Use distinct final paths for different environments. The resolved
runtime directory owns local hosting, scheduling, passive memory, plugin state,
and the default session, attachment and log paths. Shared, compiled, workspace
and agent-work directories retain their configured sharing behavior.
`environment.paths.attachmentsDir` stores runtime-managed attachment files
referenced by session/request metadata. Images and supported document files
share this store; document contents are read on demand by a request-bound tool
rather than copied into model context.
`environment.paths.sharedDir` is generated state shared across runtime
environments.
`environment.paths.compiledDir` is for optional generated context artifacts.
`environment.paths.workspaceDir` is the optional workspace context source.
`environment.paths.agentWorkDir` is the primary root for files created or
modified by plugins. Relative plugin paths and `.` resolve beneath that
configured directory; there is no fixed `sandbox/` alias.

Typical local layout:

```json
{
  "environment": {
    "paths": {
      "sharedDir": ".runtime/shared",
      "compiledDir": ".runtime/compiled",
      "workspaceDir": "workspace"
    },
    "profiles": {
      "prod": {
        "paths": {
          "runtimeDir": ".runtime/prod",
          "agentWorkDir": ".runtime/prod/agent-work",
          "sessionsDir": ".runtime/prod/sessions",
          "attachmentsDir": ".runtime/prod/attachments"
        }
      }
    }
  }
}
```

## Model sampling and reasoning parameters

The Models editor obtains parameter descriptions and effective capabilities from
the Runtime. It presents only supported transport/model controls, including
Top K, Min P, Max output tokens, Repeat penalty and an advanced Seed field.
Unknown model capabilities are identified as unknown rather than guaranteed.
OpenAI Responses and ChatGPT account transport have separate capabilities.

Use canonical parameter keys in `generation.parameters`:

```json
{
  "generation": {
    "parameters": {
      "temperature": { "mode": "inherit" },
      "top_k": { "mode": "value", "value": 0 },
      "max_output_tokens": { "mode": "omit" }
    }
  }
}
```

- `omit` sends no parameter and stops default resolution. A blank edited value
  selects omission; zero is a real value, never an omission sentinel.
- `inherit` continues to lower configuration layers and matching recommendations.
- `value` is explicit, subject to supported ranges and model constraints.
- A missing new control retains legacy behavior. Existing `temperature`, `topP`,
  `reasoningEffort`, `reasoningBudget` and mode budgets remain readable. No
  migration or default materialization occurs when loading or saving unrelated
  fields. If both spellings exist in one layer, the new control wins with a
  warning. Editing that parameter removes only its same-layer legacy alias.

Invocation/calibration overrides retain their precedence over base settings.
The final selected provider/model determines the recommendation and constraints,
including after a calibration redirect. Legacy `reasoningBudget.server-default`
still means a server-selected budget with thinking enabled, not generic omission.
Output limits, reasoning-only budgets and physical context capacity are separate.

**Apply recommended** fills supported recommended values in the current draft;
it does not save or activate configuration. Placeholders do not send values.
The editor identifies saved configuration, recommendation, provider/runtime
defaults and server decisions separately. It cannot identify whether an old
saved value was manually entered or generated by setup.

Bundled recommendation profiles live in the package's
`src/model-gateway/model-parameter-profiles/builtin/` (under `dist/` in an
installed package). Add local JSON files in `model-parameter-profiles/` beside
the main Runtime configuration file, usually `local/model-parameter-profiles/`.
Each file's basename must equal its stable profile `id`. A local document
replaces the complete built-in document with that id; fields are not deep-merged.
Profiles use `schemaVersion: 1`, `priority`, `match` entries with `kind`,
`pattern` and optional `provider`, plus `defaults`, `constraints`, `reasoning`
and `notes`. Match kinds are `exact`, `glob` and `regex`. Highest priority wins;
equal-priority matching profiles produce a warning and no selected recommendation.

Malformed local profiles produce diagnostics without preventing the rest of
the configuration from loading. A warm reload retains that file's last valid
profile; a fresh process cannot recover it. A broken local override never
silently reveals the bundled document with the same id. Correct the file and
use the normal configuration Apply flow to activate the replacement.
Validated profile data is captured in each request's model policy, including
saved approval continuations. Dispatch does not reload files from disk.

The bundled gpt-oss profile recommends temperature 1 and Top P 1, and disables
additional Top K/Min P filtering and repetition penalty with 0/0/1. It accepts
low/medium/high, maps minimal to low and xhigh to high, and omits unsupported
none with a warning. Original stored efforts are preserved. Reasoning and visible
output share the output allowance. Model names occur in profile data rather than
conditional branches in the UI or gateway.

## Environments

Use `environment.profiles` to isolate live state for `prod`, `dev`, or another
host-defined environment:

```json
{
  "environment": {
    "default": "prod",
    "paths": {
      "sharedDir": ".runtime/shared",
      "compiledDir": ".runtime/compiled",
      "workspaceDir": "workspace"
    },
    "profiles": {
      "prod": {
        "paths": {
          "runtimeDir": ".runtime/prod",
          "agentWorkDir": ".runtime/prod/agent-work"
        }
      },
      "dev": {
        "paths": {
          "runtimeDir": ".runtime/dev",
          "agentWorkDir": ".runtime/dev/agent-work"
        }
      }
    }
  }
}
```

Select a profile with:

```bash
LLM_RUNTIME_PROFILE=dev npm run dev
```

The active profile id becomes the runtime id used by the bridge.

Existing populated state in an inherited base is never automatically moved or
silently replaced by an empty environment. Loading stops with
`runtime_environment_storage_assignment_required` until that state is explicitly
assigned. For example, to retain an existing `prod` environment at `.runtime`
and add an isolated `dev` environment:

```json
{
  "environment": {
    "default": "prod",
    "paths": { "runtimeDir": ".runtime" },
    "profiles": {
      "prod": { "paths": { "runtimeDir": ".runtime" } },
      "dev": {}
    }
  }
}
```

This leaves existing Jobs and conversations in place and gives `dev` its own
namespace. Preserve any previous explicit session, attachment and trace paths
on the assigned profile too. Remove a shared `LLM_RUNTIME_DIR` override before
making this assignment because environment variables keep their precedence.
The stored Jobs must retain their original environment ID. Empty state folders
and intentionally shared or compiled artifacts do not require assignment.

## Request Runner

The runtime config owns host wiring, installed models, and plugin availability.
Plugin manifests own capabilities and implementation defaults. Runtime config
delegates model-step policy and request context budgets to one required
request-runner config:

```json
{
  "requestRunner": {
    "configRef": "./request-runner.config.json"
  }
}
```

`requestRunner.configRef` is resolved relative to the runtime config file, not
the process working directory. The referenced file owns model-step routing
overrides, timeout defaults and overrides, and the request context budget.
Fresh configurations use request-runner schema version 2:

```json
{
  "schemaVersion": 2,
  "models": {
    "defaults": {
      "profileId": "default",
      "steps": {
        "supervisor.response": "default",
        "worker.result": "default",
        "execution.response": "default",
        "tool_payload.raw": "toolPayload.raw"
      }
    }
  },
  "context": {
    "outputReserveTokens": 4096,
    "safetyReserveTokens": 1200,
    "attachmentReserveTokens": 1024
  },
  "stepDefaults": {
    "timeoutMs": 90000
  },
  "steps": {
    "supervisor.response": {
      "instructionRefs": [
        "../methodologies/response-ux.md",
        "../methodologies/memory-informed-response.md"
      ]
    },
    "execution.response": {
      "instructionRefs": [
        "../methodologies/response-ux.md",
        "../methodologies/memory-informed-response.md"
      ]
    }
  }
}
```

In schema version 2, `models.defaults.steps` is a sparse override map. A
missing model-step mapping resolves to the same id as the step, so an identity
entry such as `"capability.controls": "capability.controls"` is unnecessary.
The four entries above are the canonical non-identity overrides: three raw
response steps use the base `default` profile, while `tool_payload.raw` uses
the existing `toolPayload.raw` calibration slot. An explicit target may still
select a model profile, invocation profile, or calibration slot; an unknown
explicit target is rejected rather than replaced with a default.

`stepDefaults.timeoutMs` supplies the timeout for every step. The root `steps`
object is also sparse: add `timeoutMs` only when a step differs from the
default, and add `instructionRefs` only when that step needs additional
instructions. A missing step entry therefore uses the default timeout and has
no additional instruction references.

A request-runner config with no `schemaVersion` is the legacy v1 format
published with ABot 1.0.0. It remains supported and is normalized in memory;
the loader does not rewrite it, and adding a runtime model step does not require
the user to add a new identity mapping. `schemaVersion: 2` is the only explicit
supported version. Any other explicit value is rejected before the config is
used or written.

A fresh `abot init` creates schema version 2. Running init against an existing
project without `--force` preserves its request-runner config byte for byte,
including a legacy v1 file. Package upgrades never run a config migration or
rewrite automatically; `--force` remains an explicit request to replace the
local starter files.

Every materialized model profile declares its physical context capacity with
top-level `contextWindowTokens`. The selected profile supplies that capacity;
the request-runner context block supplies only admission headroom.

`outputReserveTokens` is input headroom for the runtime context manager. It is
subtracted while projecting messages so the prompt does not consume the whole
context window; it is never forwarded to a provider as an output limit. Model
steps may vary their prompt contract, timeout, format, or other generation
controls, including an explicit `generation.parameters.max_output_tokens` limit.
By default, the Ollama adapter sends a finite provider-native `num_predict`
derived from the physical context remaining after estimating the final provider
input. No model step or reasoning mode adds an automatic 2,048-token limit;
reasoning and visible output share the provider allowance. An explicit positive
`OLLAMA_NUM_PREDICT` overrides `options.num_predict` in the model profile, which
overrides the calculated default, including for decisions. These explicit
overrides are not clamped to the estimated remainder. Output schema size does
not impose another generation limit; schema projection, validation, input
estimation, and compaction remain unchanged.
An explicit generic output-token value takes precedence over those legacy
Ollama defaults; explicit omission suppresses them. Merely loading a model
recommendation does not change the legacy output-budget behavior.

The required context fields remain explicit. Unknown fields, unknown step ids,
and invalid explicit overrides are rejected during configuration loading;
omitting a mapping or step entry uses the schema version 2 defaults described
above. `instructionRefs` are resolved relative to the request-runner config.
The `abot init` command installs the two default root-response methodologies
beside the local configuration, and the same references are applied to
`supervisor.response` and `execution.response`. They are presentation guidance
only and cannot alter the available actions, output contract, or runtime
authority.
`worker.result` is a raw-text authoring step. The canonical override selects the
base `default` profile without changing the step's distinct runtime identity;
an installation may still configure a more specific explicit target.
`planner.decision` remains the delegated MAIN Planner contract and keeps its
configured methodology references. `planner.graph` is the separate structured
graph proposal/decline contract used by the Execution Agent advisory Planner;
it receives its own normalized mapping, timeout, output contract, and model
calibration and does not inherit `planner.decision` instruction references.
The request runner has no configurable role hierarchy or fixed sequence. A
model profile may select one code-owned execution policy; omission uses the
current Supervisor/Worker behavior:

```json
{
  "execution": {
    "policy": "supervisor-worker-v1"
  }
}
```

`execution.policy` is runtime-only metadata. It is resolved once from the
canonical primary model profile, frozen for the request, and never forwarded
to the model gateway or provider. Registered values are:

- `supervisor-worker-v1`: the behavior-compatible Supervisor root with
  optional Planner, Worker, and Reviewer calls; this is the default.
- `execution-agent-v1`: an Execution Agent root that may execute capabilities
  directly and may use its registered advisory contracts.

Both policies use the same request kernel, role-call ledger, reducer,
capability engine, persistence, and finalization. Unknown values fail
configuration loading. The field selects a registered contract policy, not an
ordered workflow or a runtime-authored semantic sequence.

## Plugin Availability

Every installed capability is declared by a package under `plugins/`. The root
runtime config only enables or filters that catalog:

```json
{
  "plugins": {
    "enabled": true,
    "allow": ["*"],
    "deny": ["filesystem.read_file"]
  }
}
```

`allow` and `deny` accept `*`, a plugin id, a capability id, or
`plugin-id.capability-id`; `deny` wins. An omitted or empty `allow` list also
selects the installed catalog. Tool contracts, implementation defaults,
secrets declarations, and skill bindings remain in each plugin package.
Runtime orchestration does not hardcode concrete tool names or use the catalog
to classify the user request.


A model profile can further restrict that catalog with `plugins.deny`, including
inside its linked `models/<profile>.config.json` file:

```json
{
  "plugins": {
    "deny": ["filesystem.read_file", "memory"]
  }
}
```

These selectors use the same matching rules as the global deny list. They can
only remove globally available capabilities. Omission or an empty list adds no
model restriction. The effective primary profile selected for the request owns
the restriction for the entire request, including delegated roles, per-step
model overrides and approval resumes. Both Supervisor/Worker and Execution
Agent use the same filtered catalog and execution guard. This metadata stays in
the Runtime and is not sent to the model provider. Plugin loading and
`prepareRequest` hooks remain part of the existing shared plugin lifecycle.

In the Web UI **Models** workspace, expand **Plugin access** to allow or block
plugins for the selected model. Expand a plugin to control its individual tools.
The switches edit exact plugin IDs and qualified `plugin.tool` deny selectors;
turning a plugin off and on preserves its individual tool restrictions. Counts
show the tools available after global and model restrictions. Save the model
file, then apply configuration changes. Global restrictions still apply and
cannot be lifted here. Shared bare-tool rules, wildcards, missing-plugin IDs and
selectors that affect another plugin remain unchanged; review them under
**Saved rules** and edit them in the displayed model configuration file.

### Experimental Code Mode

Set `plugins.codeMode` to `true` on an `execution-agent-v1` model profile
and enable the Runtime command sandbox. In an interactive Full or Full+
request, the EA searches for the underlying operations. A search with eligible
reads offers `enter_code_mode` alongside the direct actions. The EA selects the reads it needs.
Entry runs no tools. The next decision receives `run_code_mode`, script syntax, and those operations' input
and declared result-data schemas. A later script decision requires fresh entry.
Ask uses the ordinary approval flow for each plugin call. Full and Full+ use the same
permission policy as direct calls. If an adapter requires approval for the
resolved arguments, the chain stops before that operation runs.

Use `call("operation-id", {"control": value})` with the exact identifiers from
the active catalog. A script can pass one operation's result into the next
and return only the fields needed for the answer. For example, a library
plugin offering `catalog.find` and `catalog.details` could be queried like this.

```python
found = call("catalog.find", {"title": "Middlemarch"})
book = call("catalog.details", {"book-id": found["data"]["items"][0]["id"]})
return {"title": book["data"]["title"], "author": book["data"]["author"]}
```

The fixed interpreter evaluates the script in an empty managed sandbox.
The Runtime dispatches each eligible read through its request-bound plugin
implementation. The model receives the selected return value. Intermediate
results stay out of the model conversation.

One script can make up to eight reads within 90 seconds. A missing field,
failed read or unavailable sandbox stops the chain. Writes, reads marked
`directInvocationOnly`, operations requiring a separately authored payload,
attachment binding or a role-relative path, and scheduled requests use direct
operations.

For public or multi-model installs, keep each model's detailed calibration in a
separate model profile file instead of expanding the main runtime config:

```json
{
  "models": {
    "providers": {
      "ollama": {
        "type": "ollama",
        "baseUrl": "http://127.0.0.1:11434"
      }
    },
    "profiles": {
      "default": {
        "configRef": "./models/default.config.json"
      }
    }
  }
}
```

`models.profiles.<id>.configRef` is resolved relative to the runtime config
file. The referenced model file defines the provider model name, base
generation settings, physical context capacity, context-projection settings,
capabilities, and optional per-model calibration slots:

```json
{
  "label": "Replace with your model",
  "provider": "ollama",
  "model": "replace-with-model-id",
  "contextWindowTokens": 32768,
  "execution": {
    "policy": "supervisor-worker-v1"
  },
  "generation": {
    "temperature": 1,
    "topP": 0.95
  },
  "context": {
    "formatTokenAccounting": {
      "mode": "none"
    }
  },
  "calibration": {
    "supervisor.decision": {
      "generation": {
        "temperature": 0.15
      },
      "format": "json",
      "instructions": ["Return one valid Supervisor decision object."]
    }
  }
}
```

`context.formatTokenAccounting` is independent of provider identity. Omission
defaults to `estimate` with zero fixed overhead. Use `none` only when the
transport does not inject the structured schema; in `estimate` mode an
optional non-negative `fixedOverheadTokens` is added only when a structured
format is present.

`contextWindowTokens` is profile-level physical metadata. Calibration and
invocation-profile context overlays may tune provider-neutral format accounting
and token estimation, but they cannot change that capacity.

`context.maxConversationMessages` is not supported. Current-session history is
managed by the runtime as a persisted semantic checkpoint plus a protected tail
of ten complete user-agent turns. Removing the old cap prevents silent history
loss before a checkpoint covers those turns.

`context.maxToolObservationMessages` and `context.artifactContextMode` are not
supported. Tool observations and artifact context are projected by their
owning runtime contracts; model profiles cannot override those boundaries.

The request-runner config maps internal `modelStep` ids only when a target
differs from the schema version 2 identity default:

```json
{
  "models": {
    "defaults": {
      "steps": {
        "tool_payload.raw": "toolPayload.raw"
      }
    }
  }
}
```

Resolution is intentionally model-first: the request-runner default selects the
base model profile, and each mapped slot applies that model's own calibration.
Keep provider/model identity in the runtime model catalog, step selection in
`request-runner.config.json`, and per-model generation/context overlays in the
model profile file.

### Calibrating A Model By Step

A successful provider connection proves that the runtime can call the model;
it does not prove that the model is well calibrated for every semantic step.
Runtime schema, authority, timeout, and state guards keep execution safe, but
they cannot compensate for a physical context window that cannot admit required
context, provider-native output behavior that truncates JSON, or sampling
settings that make a small model unreliable.

Treat calibration as part of the exact model profile. Two profiles may expose
the same step names while needing different values. Do not copy settings from a
small local model to a hosted reasoning model, or the reverse, without
measuring the result. Selecting `execution.policy` is a separate architecture
choice; do not change the policy merely to hide a calibration problem.

Use this bounded workflow:

1. Start with the generic profile and the exact provider model id that will be
   used in production.
2. Run one representative request and locate the failing `modelStep` in the
   `model.invocation.resolved` debug event. When the failure is unclear, find
   the provider trace by `requestId` and `modelStep`, then pair its
   `provider.request` and `provider.response` entries by `invocationId`.
3. Change only that profile's matching calibration slot. Adjust one class of
   setting at a time: generation, context, format, instructions, or timeout.
4. Repeat the same request and compare observable output, structured events,
   and required artifacts. Keep a change only when it produces a measurable
   relevant improvement without a regression.
5. Test nearby inputs after the focused case passes. A calibration that solves
   one prompt by encoding its wording is not a reusable model calibration.

The common slots and their first tuning targets are:

| Step family                     | Slots                                                                                                                                                                 | Tune first                                                                                                                                                                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routing and decisions           | `supervisor.decision`, `worker.decision`, `planner.decision`, `planner.graph`, `reviewer.decision`, `execution.decision`, `auditor.decision`, `degraded.finalization` | Keep the required structured `format`, then verify complete structured output and deterministic sampling. Add short model-specific instructions only when measured behavior needs them. |
| Capability control authoring    | `capability.controls`                                                                                                                                                 | Preserve the structured controls contract without applying the short decision-output ceiling.                                                                                           |
| User-facing or delegated output | `supervisor.response`, `worker.result`, `execution.response`                                                                                                          | Sampling and any intentional provider-native output controls. Do not force JSON unless that step's contract requires it.                                                                |
| Context compaction              | `context.compact`                                                                                                                                                     | Structured format and preservation of facts that later steps still require; physical capacity remains profile-owned.                                                                    |
| Literal tool payloads           | `toolPayload.raw`                                                                                                                                                     | Literal-payload instructions and any intentional provider-native output controls. Verify the produced payload or artifact directly, not the model's description of it.                  |

New OpenAI profiles created through CLI setup, Web onboarding, or model
addition set `timeoutMs` to `300000` (five minutes) in both
`calibration["context.compact"]` and `calibration["toolPayload.raw"]`. These
profile overrides take precedence over the shared 180-second compaction and
90-second literal-payload defaults; other steps retain their own timeouts.
Explicit template timeouts are preserved, and existing profiles are not
migrated automatically. To apply these settings to an existing GPT profile,
add `"timeoutMs": 300000` to each of those calibration objects, preserving
their other fields. This does not change reasoning effort.

`timeoutMs` addresses provider latency only; raising it does not improve model
reasoning. Top-level `contextWindowTokens` declares the concrete model
profile's physical capacity. Calibration context fields can tune projection
policy but cannot override it. `generation` fields are provider-normalized,
but a provider may intentionally omit unsupported sampling fields, such as
temperature for an enabled OpenAI reasoning mode.

An omitted slot inherits the model profile's base generation and context. The
packaged schema version 2 request-runner example lists only the four canonical
non-identity overrides; all other steps resolve to their matching calibration
slot automatically. Most users therefore only need to edit the profile file
for the model they are tuning.

Whole-source SUPER compaction is the one exception for reasoning.
`super.compact.whole_source` runs with `reasoningEffort: "none"` by default,
even when thinking is enabled for the whole model or selected by the agent
mode. The default is non-binding: a reasoning effort or budget set in that
step's own slot replaces it.

```json
"calibration": {
  "super.compact.whole_source": { "generation": { "reasoningEffort": "low" } }
}
```

The default is not applied to a model whose parameter profile cannot disable
thinking, or to a profile that omits the reasoning effort control.

## Schema

The JSON schema is published as:

```ts
import schema from "@abot-ai/runtime/runtime.config.schema.json";
```

From source, regenerate it with:

```bash
npm run build-config-schema
```
