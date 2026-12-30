# Persistent Agents

The durable product contract is [agents-layer.md](../../../docs/development/agents-layer.md).
The Agents coordinator is **ABot** (`abot`). The existing Spark feature remains independent.

## Chat setup and Projects

An idle specialist with a generated profile and no existing guidance can offer setup
in the local chat. ABot, custom roles and hand-edited prompts are excluded. Opening
chat makes no setup model call. Suggest and refine use the selected profile with the
draft and preferences, without tools, chat history or project paths. Only confirmation
saves the edited text and makes it available to work sessions. Skip dismisses the
offer without changing the execution revision. Recheck revision-bound schedules
after editing a definition. After confirmation the selected model writes a short
introduction using the saved role and final guidance. It runs once in the background,
without tools or a mission. The local timeline replays the stored response. A failed
or interrupted generation leaves the settings saved and creates no placeholder.
Opening or refreshing the chat never retries this call.

The chat editor can register a new Project using the standard folder picker.
Creating it adds it to Projects immediately without starting a conversation.
The draft selects it, but only saving the instructions links it to the Agent.

The chat editor and the Agent wizard can link an existing Project. Omission keeps
the link and explicit null disconnects it. The work adapter resolves the registered
directory before use and stops if it is unavailable. Changing projects does not
move files or rebind old sessions. Direct and delegated work can use the same files
in different sessions. Without a project, files stay in their individual sessions.
Project links and setup commands are local to Web UI management.

## Execution boundary

Agents owns definitions, conversation context, missions, session associations,
decision traces, invocation accounting, Attempts, peer exchanges and schedules.
It is a client of the existing runtime. `ordinary-session-port.ts` calls the normal
managed request interface, with the Agent's selected model and ordinary permission
mode. The work session uses that same model. Approval, tool execution, request
cancellation, session history and result replay remain the existing runtime's work.
No looper, request runner, tool implementation, gateway wrapper or core compaction
mechanism is changed by this module.

The managed runtime owns the Agent application, receipt observer, schedule lifecycle
and permission checks. The Web UI and the private Socket submit commands to that
owner. Opening a conversation reads its public view. Agent onboarding and prompt
generation use the configured model profile in the runtime. The Web UI keeps device drafts, unread notifications and its local diagnostic
view. The owner filters ordinary chat summaries by session ownership before paging
them for the bridge.

## Ownership and responsibility

An Agent owns its work sessions across missions and can open a new session or
continue an exact owned session. One active or waiting mission is admitted per Agent;
other Agents can work concurrently. No session can be adopted through a model-proposed
identifier. The first work request stores its Attempt and session association before
creating the session, then durably claims dispatch before the normal request call.
`requestId` and the immutable request fingerprint identify that exact attempt. A
repeated message or claim cannot start it again.

Both model profiles use one routing decision. The provider sees short descriptions
with temporary keys for eligible work sessions and peers. The controller resolves
the selected key against the same snapshot. Keys are never persisted as identities.
The session list includes up to 24 recently used sessions with measured receipts
in this conversation. Delegated and personal work are kept separate. Recalling a
saved result binds the last six nonempty measured replies from that session
without starting another work request. A confirmed cancellation without measured
usage keeps previous measured results available for recall only. No cancelled
result is used as recall evidence. A direct reply already shown in full in
the evidence is represented by a reference in the conversation history.

In a direct chat, an Agent can remember up to four assignments it received from
ABot. The context builder verifies the sender, recipient, receipt and original
human request. Routing sees the task and delivery status. Authoring can also see
an excerpt of the reply the Agent sent. A reply may report a failure. Neither
the request nor the report verifies the current contents of a file or record.
Under context pressure this history shrinks to two entries and then drops out.
The local timeline separates delivery from progress. After an assignment, a direct
automatic reply without a new work session, session continuation or peer dispatch
is marked “No new check”. The absence of that label does not prove success. The parent
conversation, internal clarifications and delegated sessions stay isolated.

For an automatic user turn the original request can go directly to the selected
session. The controller can deliver its public reply with no further model call
only when the original assignment and a single measured result still match the
active turn. When private context is needed, the Agent writes a scoped assignment
and presents the completed result once, including any limitations. Blocked work
can still use an authorized alternative in the same session. Explicit tasks and
delegation retain their follow-up decisions. The selection stage names
in the ledger remain compatible with each profile.

Admission checks ownership, revisions, permissions, evidence and any explicit limits.
Malformed model decisions are recorded as rejected traces. Delivery and the
turn's terminal state are committed together. Delivering an answer makes no
claim that all success criteria were met. A separate completion decision binds
the current criteria and measured evidence. A peer must have a typed completed
outcome. These checks cannot prove the semantic truth of a model's conclusion.

The current deterministic progress signal is a new normalized source URL in a
completed result. Rewording the same output does not reset the no-progress counter.
A new URL is source-identifier novelty, not proof of new or correct facts. This counter only enforces a cutoff for a caller with explicit limits.

## Context, conversation and intervention

The Agent has a private durable conversation and base prompt, independent of its
work sessions. Context projection includes the current accepted request exactly
once, scoped structured state, bounded Agent history and explicitly labelled work
results. Historical conversation, peer responses and session output do not create
new task or permission authority. Full records remain in the store; bounded
projection reports omissions. No new model compactor is introduced.

A user conversation while work runs is a separate management call, serialized with
that Agent's other management calls and charged to the same mission. Conversation
mode cannot dispatch work. The Web UI presents the active task and its public
updates. Stop carries the displayed mission ID. A stale click cannot cancel the next
task on the same Agent. The runtime cancels active model calls and the exact work
requests, including delegated requests and outstanding approvals. Cancellation
does not reverse effects that already occurred.

## User control and usage

Interactive turns and new Agent schedules require no budget choice. Without
explicit limits a mission records `limits: null`. Saved per-agent defaults are
never silently applied to these missions. Usage records and single-call claims
remain durable. Unknown costs and outcomes stay unknown until resolved.
The Agent sends the actual assignment to the ordinary session. It does not
append budget instructions to the user's text.

Older schedules and clients can still supply explicit limits. Only those missions
use the allowance monitor, near-limit steering and cutoff logic. Pre-existing
limits remain in force on a resumed mission. All missions use the ordinary
runtime's authorization, cancellation, context limits and sandbox.

ABot may delegate to an available Agent within the original permissions. The
mailbox binds an assignment and its recipient before dispatch. Peer actions
and clarifications are recorded once even when no limits are set. For explicitly
limited work, the child may only narrow the parent's remaining allowance.

A child may ask ABot a clarification scoped to its exact assignment and question.
The coordinator sees the current parent request and accepted clarification.
Private conversation and standing prompts stay outside this exchange.
A typed answer resumes the child mission. `needs_user` waits for the user.
Duplicate questions and restarts never replay the reply call. Unknown or
malformed outcomes stop autonomous continuation.

## Delegated attention

Delegated approvals are visible in the coordinator conversation and the space, with
navigation to the exact child. Grants remain owned by the ordinary approval endpoint.
Each wait identity can produce its own Web notification even without an Agent revision
change. Public child progress is forwarded through exact mailbox bindings; private
assignments and reasoning stay private. One five-minute model checkpoint is charged
once to the working child's ledger.

See [incident, contracts and verification](../../../docs/development/agents/delegated-work-validation-2026-11-19.md).

## Durability and recovery

`FileAgentStateStore` is the canonical writer. Public management uses global CAS;
internal receipts use the same lock and exact source identity/revision validation.
Every load and commit checks record shape, ownership, receipts, result fingerprints
and minimum charged usage. A directory-publication uncertainty latches that instance
until reconciliation. Corrupt or unsupported data fails closed rather than creating
an empty workspace. Windows retains the existing platform-specific durability limits.

Recovery inspects existing requests only. Persisted running status is not proof that
an execution owner is alive. An unresolved request or model/peer usage is owned by
the user. Continuing after an unknown outcome requires fresh user input. It creates
a new mission and retains the original usage record.
The old request is never replayed. Durable approvals remain parked; the Agent-owned
observer can inspect their eventual existing result and continue an accepted task
without a browser tab. Cancellation follows only exact linked child missions, including
after restart, and never cancels a newer unrelated task on the same child Agent.

State schema 7 reads schemas 1–6 through a pure projection. Legacy coordinator
identity references migrate to `abot`, including peer roles, session ownership,
Attempts and verified request fingerprints. Stable request/session/message/correlation
IDs, revisions, budgets, uncertain outcomes and historical text remain intact. Only
exact former default coordinator presentation changes; custom prompts are preserved.
Known early schema-3 messages and missing peer outcomes are projected conservatively;
missing outcomes remain unknown. Reads preserve original bytes; the next explicit
mutation publishes schema 7. Older binaries reject the newer schema; there is no
silent downgrade or history stripping.

Agent schedules use their own durable file and normal Agent admission, with finite
occurrences and exact Agent revision binding. Stopping one occurrence leaves the
schedule intact. A stored, explicit per-occurrence limit remains effective.
Source-side claims prevent duplicate submission. The ordinary scheduler is unchanged. See the schedule contract and evidence in the linked development documents.

## Verification

Focused tests use scripted models and include the actual ordinary managed runtime
path for EA and SUPER, approval continuation, bidirectional peer dialogue and restart
cancellation. Additional source tests cover multi-session work, later session reuse,
context isolation, budget loans, unknown outcomes, malformed decisions, deterministic
progress, state corruption and identity migration. These checks do not establish
live local-model quality. See [module evidence](../../../docs/development/agents/module-validation-2026-11-17.md)
and [runtime integration evidence](../../../docs/development/agents/runtime-validation-2026-11-17.md).
