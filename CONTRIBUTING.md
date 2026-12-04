# Contributing

## Development Setup

```bash
npm install
npm run init -- --provider ollama --model <model-id>
npm run build
```

Use `npm run init -- --provider openai --model <model-id>` when your local
default model provider should be OpenAI instead of Ollama.

## Validation

Before opening a change:

```bash
npm run typecheck:all
npm run check:source-usage
npm test -- --run
npm run build
npm run smoke:runtime-package
npm run check:runtime-package
npm run smoke:packed-runtime-package
npm run check:publication
git diff --check
```

## Removing Replaced Code

When replacing an implementation, trace its old callers, helpers, exports,
configuration, tests and required package assets. Remove the superseded chain
within the refactor instead of leaving an unused fallback. Tests that call only
the old implementation are not evidence that production still uses it: retain
required behavior coverage at the active owner, and remove obsolete assertions.

Before deleting, check package exports, documented compatibility, plugin
registration, browser/native entrypoints, computed imports and persisted data
contracts. Keep uncertain candidates with a concrete reason; a passing build
alone cannot prove that runtime or external consumers are unaffected.

Typechecking rejects unused local declarations and parameters. `check:source-usage`
also rejects modules unreachable from production, public, plugin and operational
entrypoints; test imports do not keep production code alive. Its entrypoint list
records dynamic process entries and documented compatibility facades. Add entries
only for a traced consumer, not to silence a failure. Package script commands and
explicit operational scripts/examples are entries; helper libraries must remain
connected to one of them. Unused exports inside a live module and computed imports
still require manual tracing. Never delete code automatically from this report.

Validate the changed owners and their real callers, then build and inspect the
packed package when distribution files change. Update source/snapshot allowlists
and required assets together. Keep live-model runs and publication separately
authorized; cleanup does not grant permission to change active behavior.

## Runtime Core Rules

- Keep runtime core mechanism-only.
- Do not encode observed transcripts or scenario-specific tool sequences.
- Keep routing, recovery, progress, and finalization separated.
- Put tool-specific behavior in tool modules, adapters, or filesystem-facing
  layers.
- Keep plugin behavior outside orchestration.

## Generated And Local Files

Do not commit local runtime output or machine-specific config:

- `.env`
- `runtime.config.json`
- `local/runtime.config.json`
- `.runtime/`
- `logs/`
- `sandbox/`
- `sessions/`
- `dist/`
