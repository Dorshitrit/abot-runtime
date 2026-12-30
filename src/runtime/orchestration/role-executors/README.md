# Role executors

This directory owns the mechanical execution boundary between registered runtime
roles and the role-call ledger.

- `registry.ts` composes registered executors and exposes the stable registry
  facade.
- `activation/` owns one role's activation loop, result normalization, and
  capability-continuation validation.
- `child-invocation/` owns the open-execute-return transaction for delegated
  child roles, transports optional policy-bound result receipts, and validates
  their ledger projections.
- `shared/` contains invariants and diagnostic-context construction used by
  both lifecycles.
- `contracts.ts` and `diagnostics.ts` remain the stable contracts and
  observability boundary.

These modules must not choose semantic workflow. They enforce the ledger,
continuation, and registration contracts around decisions made by role
executors. Transporting a receipt does not grant it completion authority.

The request composition decorates SUPER Workers with assignment-bound steering.
A superseded Worker returns a runtime-issued `yielded` control receipt through
the same exact-caller child transaction. It does not claim completed or failed
work; settled capability evidence remains canonical. Generic role activation
does not interpret user updates or select the caller's next action.

Recognized model-output validation failures after repair exhaustion, typed
provider/transport failures, output truncation, and local model-step timeouts
bound to the active child step are contained around the active executor call.
They return a passive failed result to the exact caller through the existing
terminal normalization and child-return transaction.
SUPER registers only the Worker executor. Failed Workers retain runtime-issued
work receipts. The ledger still validates historical Planner and Reviewer
receipts. A Worker retries a local
`capability.controls` timeout once before returning an exhausted timeout to
its caller. EA binds advisory `planner.graph` and `auditor.decision` failures
to the canonical Planner and Reviewer role IDs. Invalid Auditor output cannot
establish a review verdict. Request cancellation and the request-wide
deadline retain priority over a local step timeout.
Gateway invocation failures are typed at their transport boundary and bound to
the actual model step, without interpreting error text or accepting partial
output. Existing step-failure diagnostics retain a bounded, privacy-aware error.
Root SUPER failures retain their existing Degraded finalization path.
Cancellation, unrecognized local faults, and stale or invalid ledger transitions
still propagate as failures.
