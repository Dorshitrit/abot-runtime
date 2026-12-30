# Troubleshooting

## `runtime.config.json` Is Missing

The default config file is optional. For local development, prefer an ignored
local config:

```bash
npm run init -- --provider ollama --model <model-id>
```

## Model Gateway Returns 500

Check whether the configured provider is installed, running, and reachable.
ABot Runtime provides the Ollama adapter; it does not install the Ollama server
or download model weights.

For Ollama, install it from the
[official download page](https://ollama.com/download), make sure its service is
running, and then pull the exact model id used by the runtime profile before
checking the API:

```bash
ollama pull <model-id>
curl http://127.0.0.1:11434/api/tags
```

Confirm that the response lists the same `<model-id>` configured in the model
profile. `127.0.0.1` is the runtime process's own loopback network; it is not
automatically the Windows host from WSL, the container host from inside a
container, or a remote Ollama machine. In those layouts, pass an address
reachable from the runtime to the initializer with
`--base-url http://<ollama-host>:11434`, or update
`models.providers.ollama.baseUrl` in existing runtime config. Run the
`/api/tags` check against that URL.

See [Running Locally](running-locally.md#ollama) for the complete Ollama setup
sequence.

Check gateway logs:

```bash
tail -n 100 .runtime/shared/logs/model-gateway.jsonl
```

If `MODEL_GATEWAY_TRACE_FILE` is set, read that file instead.

## Missing OpenAI API Key

Set the key in the environment, not in JSON config:

```bash
OPENAI_API_KEY=...
```

Provider config should contain only the env var name:

```json
{
  "type": "openai",
  "apiKeyEnv": "OPENAI_API_KEY"
}
```

## Long-Term Memory Cannot Be Enabled

First confirm that the provider already exists in `models.providers` and that
the embedding model is available from the same provider endpoint used by the
Runtime. Then run:

```bash
npx abot memory status
npx abot memory models --provider <provider-id>
npx abot memory enable --provider <provider-id> --model <embedding-model-id>
```

The provider may report that model discovery is unsupported; this is expected
for OpenAI and means the model id must be entered manually. Enablement writes no
configuration unless the real embedding probe and full config validation pass.

After enabling or disabling memory, restart ABot. If memory later becomes
unavailable, inspect the Runtime trace for `runtime.long_term_memory` diagnostics.
The normal final response should still complete because memory failures are
isolated from response delivery.

## Upgrading from System Probe

ABot no longer bundles the `system-probe` plugin or the **Machine health review**
starter. Existing workflows can still refer to `system_probe.inspect_system_state`
or `system_probe.inspect_disk_state_for_path`. The upgrade does not redirect
these calls or grant access to `system` or `exec`.

- Review **Plugins** and model permissions. A restrictive `plugins.allow` list
  containing only the old plugin or tool selects no installed plugins while
  it is absent. Clearing the list allows all otherwise eligible plugins.
  Select the tools you intend to allow before removing an obsolete rule.
- Pause affected schedules while you edit. In Studio, replace the missing
  **Tool** operation and check the inputs of steps that use its result.
  For an **Agent**, open **Edit step** and mark each obsolete operation
  under **Agent tools** for removal. Review the instructions and any
  replacement operations, then choose **Save step**.
- Choose **Check**, review permissions and **Publish**. Start a new run
  before resuming the schedule. Replaying an old run uses its original revision.

Before installing a plugin that reuses an old tool name, review the source,
saved selection rules and automation permissions. A compatible operation
with the same tool name, operation ID and contract version can match an
existing grant.

## ABot Studio Reports `automation_contract_changed`

Studio checks the tool and model contracts pinned at publication before a run
starts. A missing plugin operation or a change to the plugin `effect` field
can affect a Tool step or an operation assigned to an Agent. A mismatch
blocks the run before any workflow step executes. Replaying an older run still
checks its original revision.

1. Open the workflow in **ABot Studio**. Review its steps, selected operations
   and permissions. Check for unpublished draft changes before proceeding.
2. For a folder source, enter patterns under **Exclude outputs and archive paths**
   for any generated files or archives. For example, use `reports/**` if the
   workflow saves reports there. A plugin step requires an exclusion because
   generated files can otherwise trigger another run.
3. Choose **Save draft** to create a new revision, then **Check** and **Publish**.
   Start a new run using that revision. Existing run reports retain their
   original receipts.

## Runtime Connects But App Requests Do Not Arrive

The runtime bridge client connects outbound to `agentBridgeUrl`. Make sure the
bridge server is running, the URL is correct, and `AGENT_BRIDGE_TOKEN` matches
the bridge configuration when auth is enabled.

## Dev And Prod Use The Same State

Check the active profile:

```bash
echo "$LLM_RUNTIME_PROFILE"
```

Use environment profiles to isolate state:

```json
{
  "environment": {
    "default": "prod",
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

## Package Smoke Checks Fail

Run the checks from a clean working tree after building:

```bash
npm run build
npm run smoke:runtime-package
npm run check:runtime-package
npm run smoke:packed-runtime-package
```

Do not publish if package checks include `.env`, `local/runtime.config.json`,
tests, source maps, local runtime state, or model-gateway server internals.
