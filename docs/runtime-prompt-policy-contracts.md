# Runtime Model and Policy Contracts

Model instructions are runtime behavior whenever output is parsed into a strict
decision. The runtime has one canonical root kernel and RoleCall ledger. A
request-frozen execution policy selects the model-facing root and subordinate
contracts without selecting a fixed workflow.

## Structured Model Boundaries

| Boundary                   | Instructions and schema                                                                                               | Executable validation                                                                                                                                                                                                                     | Primary coverage                                                                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supervisor decision        | `src/runtime/steps/supervisor-decision/`                                                                              | strict parser, root identity, direct Worker or `create_plan` routing, and runtime-owned receipts with verified lineage for returned work                                                                                                  | `supervisor-decision.test.ts`, `supervisor-plan-contract.test.ts`, `role-call-work-receipt-continuation-pr1.test.ts`, `supervisor-request-runner.test.ts`                                                |
| Supervisor response        | `src/runtime/steps/supervisor-response/`                                                                              | exact active root and bounded returned-child context; legacy normalized terminal mode                                                                                                                                                     | `supervisor-response.test.ts`, `supervisor-request-runner.test.ts`, `request-finalization.test.ts`                                                                                                       |
| Execution Agent decision   | `src/runtime/steps/execution-agent/`                                                                                  | strict parser, direct-policy actions and root capability authority, exact canonical state                                                                                                                                                 | `execution-agent-decision.test.ts`, `execution-agent-request-runner.test.ts`, `model-work-plan-contract.test.ts`, `model-work-plan-runner.test.ts`                                                       |
| Execution Agent response   | `src/runtime/steps/execution-agent/response-*`                                                                        | raw non-empty bounded text from the exact accepted response state; direct-policy exact terminal mode only                                                                                                                                 | `execution-agent-request-runner.test.ts`, `request-finalization.test.ts`                                                                                                                                 |
| Worker plan                | `src/runtime/steps/worker-plan/`, `src/runtime/request/root-plan-dispatch.ts`                                         | shared schema and parser for ordered items, per-item capability scopes, and dispatch of one Worker at a time from the committed plan                                                                                                      | `supervisor-plan-contract.test.ts`, `planner-plan-contract.test.ts`, `role-call-supervisor-plan.test.ts`, `role-call-planner-events.test.ts`                                                             |
| Saved SUPER approvals      | `src/runtime/request/approval-continuation.ts`, `src/runtime/local-host/saved-approvals.ts`                           | reject an active legacy Planner caller before execution, preserve completed Planner history and resume current Worker assignments                                                                                                         | `role-returned-approval-runner.test.ts`, `request-execution-policy-composition.test.ts`                                                                                                                  |
| Planner Graph advisory     | `src/runtime/steps/planner-graph/`                                                                                    | bounded acyclic proposal or decline from the exact advisory objective; no execution authority                                                                                                                                             | `planner-graph-development-topology.test.ts`, `execution-agent-advisory-executors.test.ts`, `model-work-plan-events.test.ts`                                                                             |
| Worker decision            | `src/runtime/steps/worker-decision/`                                                                                  | strict parser, exact Worker activation, offered capabilities and compact dependency receipts. A planned Worker receives its own objective, direct results and verified prior evidence without the broader request or plan summary         | `worker-decision.test.ts`, `worker-capability-decision.test.ts`, `role-call-dependency-work-receipt-pr1.test.ts`, `planner-worker-context-isolation.test.ts`, `planner-worker-tool-result-scope.test.ts` |
| Worker result              | `src/runtime/steps/worker-decision/result-author.ts`                                                                  | the runtime assembles a report from the accepted assessment and available execution or dependency evidence. Otherwise the model authors raw text within the same assignment scope                                                         | `worker-decision.test.ts`, `worker-execution-report.test.ts`, `worker-report-dependency-view.test.ts`, `planner-worker-context-isolation.test.ts`, `supervisor-request-runner.test.ts`                   |
| Auditor advisory           | `src/runtime/steps/auditor-decision/`                                                                                 | Auditor-selected exact originals, full inventory coverage, additional bundle requests, and unchanged-review suppression                                                                                                                   | `auditor-evidence-contract.test.ts`, `auditor-evidence-runner.test.ts`, `auditor-context-admission.test.ts`, `execution-agent-advisory-executors.test.ts`                                                |
| Capability payload         | `src/runtime/orchestration/worker-capabilities/payload-author.ts`, `src/runtime/request/worker-capability-payload.ts` | frozen policy, selected operation, immutable controls and payload contract. Only a bound plan item can omit the request source. The runtime removes work-result receipts and lineage before raw authoring                                 | `planner-worker-context-isolation.test.ts`, `worker-capability-payload-author.test.ts`, `worker-payload-dependency-projection-pr1.test.ts`, `execution-agent-request-runner.test.ts`                     |
| Degraded finalization      | `src/runtime/steps/degraded-finalization/`                                                                            | bounded failure rendering only                                                                                                                                                                                                            | `degraded-finalization.test.ts`, `request-finalization.test.ts`                                                                                                                                          |

Instructions explain semantic choices. Parsers validate exact output shapes.
The RoleCall ledger and shared capability binding remain the executable
authority; prompt text never writes canonical state.

## Configured Root Response Methodology

`supervisor.response` and `execution.response` share the configured
`response-ux.md` and `memory-informed-response.md` references. The first is
always-active editorial guidance. The second governs restrained use of the
optional passive long-term-memory projection. Neither methodology changes the
response schema, current user intent, evidence requirements, routing, action,
or completion authority.

## Authority Rules

- Every request has one canonical root. The frozen policy selects its
  Supervisor or Execution Agent model-facing contract; only that root can
  return the final user-facing response.
- The default policy is `supervisor-worker-v1`. A configured profile can
  select `execution-agent-v1`. The policy stays fixed throughout the request.
- An active role model alone chooses its next semantic action.
- The Supervisor can delegate one objective. With planning authority, a
  registered Worker and available call budget, it can issue `create_plan`
  with ordered Worker assignments. The runtime validates each objective and
  capability scope before dispatch. Each Worker return settles one item.
  Completion and ordinary blockers advance to the next pending item automatically.
  A direct Worker can request `change_tools` with a reason when its assigned
  groups exclude an available capability. This stops the queued remainder and
  returns control to the Supervisor immediately. Prior results remain available.
  Only the Supervisor can delegate unfinished work with a different scope.
  The request itself grants no access and performs no tool action.
- In SUPER, each Worker receives its own assignment. Prior Worker results
  carry actions, outcomes, errors and evidence without the earlier objective
  or completion assessment. A tool-free Worker's findings remain available
  as model-authored reference data. The same view feeds Worker compaction.
  The Supervisor and the stored source retain the complete report.
  For a prior compacted process result, a matching execution and source
  fingerprint let the next Worker see the verified stream counts and
  truncation status. Those facts describe the returned streams only.
  When two measured windows suffice, SUPER prefers a Markdown section
  boundary. Otherwise it prefers a nearby line ending and measures the
  adjusted slice again. Window boundaries alone cannot establish missing
  input or truncation. Seek specific missing details after compaction.
- SUPER keeps `planner.decision` for configuration and history only.
  The Execution Agent uses `planner.graph` for a bounded proposal or decline.
- In SUPER, the Worker selects ordinary capabilities. The Supervisor handles
  requested personal Skill creation and updates. In EA, the root selects
  capabilities directly. Both policies share binding, payload authoring,
  adapter execution and settlement.
- The Supervisor evaluates returned work and can delegate missing work directly.
  SUPER has no Reviewer executor. Existing Reviewer receipts keep their
  original caller and evidence bindings. EA retains its advisory Auditor.
- Under `supervisor-worker-v1`, the runtime issues `work_result_v1` for terminal
  Worker results and validates stored Planner receipts. The exact caller may receive the compact
  receipt and a fingerprint-verified lineage projection derived from the
  canonical ledger. They establish provenance only; the active model still
  owns the semantic next action and must not treat them as proof of correctness.
  Model-supplied receipts are rejected and `execution-agent-v1` is unchanged.
- The Execution Agent treats a selected project or working folder as location,
  not authorization to repurpose a discovered application. Its policy favors
  a new observed-free destination for a new app and clarification when the
  intended existing target remains ambiguous. This is model policy, not a new
  filesystem sandbox. Complex integrated or sequential development may use
  advisory planning; simple requests retain a direct path.
- An Execution Agent may explicitly adopt a returned Planner proposal and
  report item statuses alongside its existing action. The ledger validates
  the full definition against the exact completed Planner proposal, including
  summary, ordered item IDs, titles and objectives, before emitting plan events.
  Adoption, source replacement and restored state use the same resolver.
  Progress is a model report, not evidence that the paired action succeeded.
  Policy requires matching an item's actual acceptance criteria: static checks
  or written test instructions cannot stand in for unperformed functional tests.
  The advisory remains passive until adoption; delegated plan semantics are
  unchanged.
- Auditor chooses its original evidence from the full canonical work inventory
  and can request a different complete bundle through `needs_evidence`.
  Inventory previews are not proof. Pass requires every inventory ID classified
  and every needed original present in the current exact bundle. Runtime
  admission validates identity and exact retention against the configured model
  context budget, without a separate fixed entry/character limit or choosing
  semantic relevance. Identical receipt supplements may point to their exact
  location within the unchanged original adapter result; distinct data remains
  complete. Unchanged finished reviews are not offered again; new work or
  steering reopens them. The root normally requests completion review after
  implementation and available validation, then addresses concrete findings
  before re-review. Earlier targeted review remains a model decision when
  requested or useful for the next implementation decision. The root owns
  remediation and final response; availability never schedules an audit.
  Advisory results retain the shared 8,192-character receipt limit. The review
  schema and assignment expose a description limit derived from the complete
  metadata, evidence IDs and worst-case JSON escaping. Metadata that leaves no
  room for a description fails before review; evidence and IDs are not shortened.
- `reconsider_capability_selection` is a canonical mechanical transition after
  direct controls refinement exhausts structured-output validation. It
  executes nothing, makes no semantic judgment, chooses no replacement, and
  cannot be treated as tool evidence or completion.
- A child result returns only to its exact caller frame.
- Runtime code must not infer role choice from prompt words, paths, tool names,
  task categories, or model prose.

## Editing Rule

When changing a model or policy boundary, update its owner and matching
coverage:

- decision shape: prompt, format, parser, and role test;
- execution-policy authority: code-owned policy composition, RoleCall reducer,
  and cross-policy negative controls;
- call legality: role-call reducer/registry and ledger tests;
- capability contract: shared capability binding/payload author or concrete
  adapter tests;
- client presentation: post-commit event projector and event-contract tests;
- final persistence: request finalizer and session/request tests.

Keep production guidance generic. Concrete tool behavior belongs to the tool or
plugin, and client presentation must never become orchestration state.
