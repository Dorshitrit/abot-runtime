# Changelog

All notable changes to this project should be documented in this file.

This project follows semantic versioning after the first public release.

## 3.2.0 - 2026-12-31

You can now edit a workflow while keeping the whole graph in view, open an
Agent chat without leaving your workspace and choose how a local model
handles tasks. Optional setup questions help ABot tailor replies to you.

### Upgrading from 3.1.0

- **Studio workflows.** A change to a model's effective decision timeout
  or reasoning extension can stop a published workflow before it starts.
  If you see `automation_contract_changed`, review the affected steps,
  [publish a new revision](docs/troubleshooting.md#abot-studio-reports-automation_contract_changed)
  and start a new run. Replaying a run still uses its original revision.
- **Agent Notes.** Existing notes need no migration. Sharing with Supervisors
  is off by default. Access follows the profile ID, so revoke it before
  reusing that ID for another model.

### Added

- ABot Studio now shows a workflow canvas beside the step editor. Start
  from a template, inspect connections and filter past runs by date.
- When adding a llama.cpp or Ollama model, choose an Execution Agent (EA)
  to work directly or a Supervisor Agent (SA) to delegate work and check
  results. You can change the route later in **Models**.
- In **Agent Notes**, set your name, preferred language, time zone and
  reply style. During setup, you can review and edit the notes ABot drafts
  from your answers before saving them.
- In **Tables → Agent Notes**, you can give individual Supervisors read-only
  access to your preferences and summary. Both the environment and the
  model profile must allow Tables access. Supervisors cannot read the
  Details field, and Workers receive no note text.
- Open an Agent chat from the sidebar over your current workspace. Move
  or expand the chat and return to the work underneath.

### Changed

- Home greets you by name. New schedules use your preferred time zone when
  set. An explicit choice takes precedence, and existing schedules keep
  their time zones.
- Memory shows which embedding profile is active, which changes need a
  restart and which profiles are still in use.
- You can see the model provider in **Schedules**. The built-in Studio
  skill helps agents distinguish scheduled chats from workflows with
  connected steps.
- On llama.cpp and Ollama, active reasoning before the first answer can
  extend a decision deadline up to six minutes from the start of the step.
  Longer deadlines remain in effect. Explicit step and model calibration
  timeouts stay fixed.

### Fixed

- On llama.cpp and Ollama, ABot can detect repeated text or JSON patterns
  in streamed reasoning before the answer starts. It can retry once within
  the same deadline. On the EA route, the retry asks for a shorter plan
  when space allows.
- Local setup refreshes model and embedding choices when you change
  connections or add a GGUF file. Going back in setup preserves saved
  llama.cpp thinking settings. Selecting **Inherit** or turning thinking
  off clears the previous budget override.
- Studio keeps unsaved edits when the workspace refreshes.
- Plugin updates now wait briefly for background polls to finish and
  defer activation if the Runtime is still busy.

## 3.1.0 - 2026-12-30

ABot can now read documents you attached earlier in the same chat, follow
links across web sources and restore files replaced or deleted by a sandbox
sync. You can also set up a specialist in chat and link it to a Project.

### Upgrading from 3.0.0

- **Back up before upgrading.** If you may need to return to 3.0.0, stop
  ABot and back up each environment's Runtime data directory first. Version
  3.1.0 reads existing Agent data and schedules, but 3.0.0 cannot read
  `agents/state.json` or `agents/schedules.json` once saved in the new formats.
- **System Probe.** ABot no longer bundles `system-probe` or the **Machine
  health review** starter. Saved rules do not grant access to `system` or
  `exec`. Keep restrictive allowlists intact while you choose replacements.
  Clearing the last entry allows all otherwise eligible plugins.
  [Review affected workflows](docs/troubleshooting.md#upgrading-from-system-probe).
- **Studio.** A missing operation, the updated Exec input contract or a
  changed tool input timeout for an Agent can stop a published workflow with
  `automation_contract_changed` before any step runs. Pause affected schedules,
  repair the draft, check permissions and publish a new revision. Start a new
  run. Replaying an old run still checks the original revision.
- **Pending SUPER approvals.** A Worker waiting under a legacy Planner cannot
  resume that approval. Cancel the wait, check which actions completed and
  submit only the remaining work. Completed Planner history can stay in place.
- **Agent limits.** New tasks and schedules no longer inherit saved per-Agent
  budget defaults. Explicit limits on existing schedules and resumed work
  still apply. Review your limits before starting unattended work.
- **Plugin authors.** The built-in attachment reader reserves the tool name
  `chat_attachments` and the operations `read_attachment` and
  `list_chat_attachments`. The loader skips plugins that declare any of them.

### Added

- EA and SUPER can list and read supported attachments from the current
  message or earlier messages in the same chat. Ask requires approval.
  Full and Full+ allow reads automatically. Add `chat_attachments` to
  `plugins.deny` to disable the reader.
- Web research can open results and public URLs, find passages and read
  numbered lines or links within a request. With reader access, keyless
  Light search can discover linked sites beyond its default catalog.
  A custom source list disables linked discovery.
- Outside Projects, sandboxed Exec and System commands save originals before
  syncing replacements or deletions to the work folder. Open **Restore points**
  in the original chat or Agent work session to preview and restore files.
  [Storage limits and exclusions](docs/projects-and-full-plus.md#restoring-a-file-outside-a-project)
  apply. Restore points expire after seven days or when the session is deleted.
- In the local Web UI, refine a specialist's instructions in chat and link
  a Project for direct and delegated work. An Agent can recall recent
  assignments it received from ABot and the replies it sent.
- Exec accepts literal standard input. Studio run reports retain command
  output and errors separately within the available storage budget. The
  Plugin SDK provides an optional contract for process status and output limits.

### Changed

- In SUPER, the Supervisor plans work, dispatches Workers in order and
  evaluates their results. It can pass verified output to dependent Workers.
  Existing Planner and Reviewer settings remain readable. EA retains its
  advisory Planner and Auditor.
- Home has a pinned composer, movable Agent chats and an unread error count.
  The conversation sidebar adds inline search, filters and date groups.
  Context compaction appears as one expandable row.
- New Web setups start with System off. Existing selections are preserved.
  You can enable or disable built-in Skills separately in each environment.
- Supported managed llama.cpp installations offer an optional engine update
  that preserves models and settings. The model editor adapts thinking
  controls to the active template. The default minimum timeout for preparing
  tool inputs is six minutes on llama.cpp and Ollama, and three minutes on
  other providers. Explicit timeouts and step calibration take precedence.

### Fixed

- Routine plan updates stay in the plan drawer on both routes, including
  after reopening a chat. The work timeline keeps tool actions, blocked
  steps and errors.
- Studio identifies unavailable operations. You can remove individual
  missing operations from an Agent step without losing the other selections.
- The Resources picker preserves a path you enter while a folder loads.
  Chat history searches sort matches by the time of the matching message.
- SUPER checks table row values against the selected table's schema and
  retains evidence of completed writes across context compaction.
- Provider failures show more specific diagnostics. Local tool input
  preparation now shows the first timeout retry.

## 3.0.0 - 2026-12-26

ABot 3.0.0 can find a message in an earlier chat, link you back to it
and show you which memories it saved. **Before upgrading from 2.9.0**,
review the changes below to bundled tools, permissions and Studio workflows.

### Breaking changes and upgrade notes

- **Project files and attachments.** ABot no longer bundles `filesystem`,
  `filesystem-ea`, `document-reader`, `code-outline`, `json-inspector`,
  `project-orientation` or `capability-brief`. Use Local Search for names
  and text, and a compatible plugin or authorized shell commands for project
  edits. Extracting text from a chat attachment requires a compatible reader.
  Resources still indexes supported files independently. See
  [Migrating file and document tools](docs/plugins.md#migrating-file-and-document-tools).
- **Shell access.** Saved rules for retired tools do not grant access to
  `exec`. Review your model and plugin settings. Ask and Full require
  approval for each enabled `exec` action. Full+ runs it automatically.
  Shell edits do not create per-file restore points, even in the sandbox.
- **Studio automations.** Republish workflows that use plugin operations,
  including tools assigned to an agent. The plugin contract changed, so
  older revisions can stop with `automation_contract_changed`. Replace
  retired steps and exclude generated files and archives from watched
  folders. [Publish a new revision](docs/troubleshooting.md#abot-studio-reports-automation_contract_changed)
  and start a new run. Replaying an old run checks its original revision.
- **Chat permissions.** The Runtime now saves the tool permission mode
  with each conversation. Chats without a saved mode open in Ask, even if
  the browser remembers another mode. New drafts use your last selection.
  Changing modes leaves active requests, queued sends and pending approvals
  on their original settings.
- **Pending writes.** If the Execution Agent requested a tool while
  drafting a file in 2.9.0, an approval tied to that handoff cannot
  resume after the upgrade. Cancel the wait and submit the request again.
- **Code Mode.** The experimental script runner has been removed. Existing
  profiles still load, but `plugins.codeMode` has no effect.

### Added

- In a regular chat, the Execution Agent (EA) can search visible messages
  in other regular chats in the same environment and read the conversation
  around a match. Follow a link in the Web UI reply to the original message.
  Search results can reach the selected model. The usual approvals apply.
  To disable this capability, add `session_history` to `plugins.deny`.
- EA can look for matching file names, table names and chat excerpts in
  one search when multiple sources are available. Local Search also finds
  files by parent folder name. Name searches skip file contents and rows.
- With long-term memory enabled, use **View memory** after a reply or
  **Session memories** in the conversation menu to see what ABot saved.
  The Web UI can warn you when an explicit save fails, even if other
  memories in the same reply were saved.
- In Full+, ask EA or SUPER to correct or forget one fact you explicitly
  saved in chat. Records edited in Memory must be managed there. Forgetting
  a fact leaves the conversation history intact.

### Changed

- EA can search and reread the original tool output after a long task
  has been summarized. Large results can be summarized in sections. SUPER
  carries confirmed file changes between workers and into review.
- EA and SUPER detect repeating sequences of up to three tool decisions
  and warn the model before blocking another repetition.
- Shell commands default to the request's work folder when `cwd` is omitted.
  Sandboxed commands using the same source folder now wait for the previous
  command to finish syncing, even across chats. Waiting counts toward the
  timeout. Edits outside this queue can still be overwritten.
- Collapsed thinking previews show the latest lines. When you create a
  schedule, ABot asks the model to write its prompt in your language.

### Fixed

- If a sandboxed command deletes a file but its replacement cannot be
  exported, ABot withholds the sync to protect the original. Diagnostics
  distinguish files excluded on input from outputs that could not sync.
- Steering a SUPER Worker preserves tool results that finished before the
  interruption. A rejected steering message stays in the draft.
- Skipping a missed Agent schedule no longer triggers the next run early.
- `abot start` reports a busy Web UI port and explains how to change it.
  `abot add-model --default` updates response steps that used the previous
  default and preserves steps assigned to other profiles.

### For plugin and host developers

- Use `catalogGroups` for discovery and return `ok` and `content` with
  evidence of any changes. The loader accepts valid legacy declarations
  but discards `effect`, `routingCapability` and `resultReferences`.
  `mutationSuccessResult` is now a deprecated alias of `successResult`.
  For plugins that also support 2.9.0, keep its required manifest fields
  and `producedNewInformation` result flag. See the
  [plugin migration guide](docs/plugins.md#reporting-results-and-upgrading-plugins).
- Hosts can read the optional fourth argument to `EventSink.completed`
  for links to chat messages. Each reference identifies a range in the
  plain reply text using UTF-16 offsets.

## 2.9.0 - 2026-12-19

ABot 2.9.0 brings your agents and their conversations together on Home.
You can manage schedules from other chats and update community plugins
without reinstalling them. See the upgrade notes below if you use Node.js 26
or integrate the Runtime into another application.

### Added

- In Chat and Spark, follow the current step above the composer, expand
  the plan to see the checklist, or jump to the matching approval card.
- In Memory, review learning candidates alongside saved memories. You can
  see which details ABot is still evaluating and decide what to save.
- Opening **Plugins → Installed** checks the Marketplace for updates to
  community plugins installed through ABot. Successful checks are cached
  for 24 hours. Use **Check for updates** to refresh sooner. Review changes
  and approve the exact revision before installation. Updates preserve
  compatible settings, secret references, disabled tools and environment data.
- SUPER Workers can read and manage Tables when you enable agent access
  in Tables and turn on Tables access for the Supervisor model. The model
  setting defaults to off. Enabled Workers can change records without
  per-action approval. Agent Notes remain exclusive to the Execution Agent.

### Changed

- Home now opens the Dashboard. Manage agents and open their conversations
  from the agent bar. Home and Chat share a composer with file names and
  sizes above the draft. Navigation and Spark follow your Appearance palette.
- Review pending tool approvals one at a time. You can move between
  requests without losing a draft rejection message.
- New schedules inherit the creating chat's permission level. You can
  manage schedules across chats and projects in the same environment
  at your permission level or below. The schedule keeps its original
  permissions when edited. Chat shows the local time and access level.
- The Execution Agent discovers table names on demand. When updating a
  list, it is prompted to respect the source you chose and ask if several
  sources fit. It can append a row using a current table schema without
  reading existing rows. Editing or deleting rows still requires a read.
- Plugins can supply optional `searchKeywords` to help the Execution Agent
  find tools. The agent can reuse prior matches without carrying every
  unused read operation's full instructions in each decision.
- Agents get one more attempt before repeated tool selections or operations
  stop a run.

### Fixed

- Steering an active Execution Agent request keeps relevant results
  available and prevents superseded actions from starting. Actions already
  running can finish before the next decision.
- SUPER can interrupt and retry a Worker decision that repeatedly selects
  the same operation for a known target while streaming.
- Moving a schedule preserves its reasoning settings. New schedules
  inherit the target model's settings. You can change reasoning separately
  for models that support it.
- Table results in chat history omit temporary row and Trash references.
  When a reference expires, the agent gets instructions to read the
  affected records again.
- If the Socket CLI detects a configuration mismatch, it explains how to
  reconnect using the working directory and settings from `abot start`.

### Upgrade notes

- If you use Node.js 26, upgrade to 26.15.1 or later before starting ABot.
- The generated SPARK HOME screen and its API have been removed. Spark
  chat and learning remain available. Existing screen files stay on disk.
  Restart Web and Runtime together. If you embed ABot, see the
  [Runtime library migration guide](docs/runtime-library.md#upgrading-from-spark-home).
- Document Reader is available only to the Execution Agent. New
  `insert_text_after` calls require `placement`. Choose `inline` for an
  exact insertion or `new_line` to preserve line endings and the file's
  final newline state. Pending approvals keep their original content.

## 2.8.0 - 2026-12-16

ABot 2.8.0 adds Tables and Agent Notes, improves how agents reuse earlier
results in long tasks, and lets you set parallelism per llama.cpp model.
If you use custom plugins or Code Mode scripts, see the upgrade notes below.

### Added

- Use Tables in the local Web UI to manage lists and records separately for
  each environment. Search records, edit cells, and restore deleted tables,
  rows or columns from Trash.
- Agent access to Tables is off by default. Enable it from Home or Tables
  to let the Execution Agent read, edit and delete records without separate
  approval. Table data may reach the selected model, including cloud models.
- With access enabled, the Execution Agent can maintain Agent Notes across
  chats. The summary holds up to 800 characters and appears automatically
  when context allows. The agent can request up to 8,000 characters of
  separately stored details.
- Set 1–8 parallel slots per llama.cpp chat model. Each slot gets the full
  context configured per request, so more slots require more memory.
  The default is one slot.

### Changed

- The Web UI groups consecutive Agent Tables actions in the timeline.
  Expand the group to see which tables the agent searched or changed,
  how many rows it updated and which actions failed or made no changes.
- The Execution Agent can see available sources when it starts a request
  and reuse tools from earlier searches in that request. When a detail
  is missing, it can ask a focused follow-up question. You can also
  specify which source it should use.
- After compaction, the Execution Agent can immediately search several
  terms across saved tool results and pass selected excerpts to writers.
  The timeline shows “Reviewing earlier results” during successive lookups.
- The Execution Agent can read Skills by name and see which current Skills
  are already in context. Creating, renaming or restoring a personal Skill
  now checks for a name conflict.
- SUPER passes selected evidence through the Planner to Workers and shows
  earlier Workers' results separately from the current assignment.
- Default Execution Agent text reads return the whole file when it fits
  the byte limit, even beyond 120 lines. Creating a file now returns a
  reference the agent can use to edit it in the same request.

### Fixed

- The Runtime accepts results from older Companion versions that send
  text in the `output` field. Custom plugins still need to use `content`.
- The Execution Agent can retry a response cut short after conversation
  history was compacted without losing the current session context.
- OpenAI requests now omit the unsupported `uniqueItems` schema keyword.
  The runtime still checks for duplicate selections.
- Reduced repeated tool output, previews and summaries in model inputs.
  The Execution Agent can keep retrieved excerpts across tool calls
  within its context budget.
- On macOS, refreshing Home with Gmail or Google Calendar connected could
  stall the Web UI while closing file watchers.
- Reading large GGUF tokenizer metadata now takes fewer disk reads when
  saving llama.cpp settings.

### Upgrade notes

- **Breaking change for plugin authors.** Tool results now require
  `content` instead of `output`. Update SDK calls, `contextTextFields`
  and result metadata paths in plugin manifests, then rebuild custom
  plugins. Use `summary` for a distinct description and `change.content`
  for a separate change receipt previously stored in `data.mutationGrounding`.
- In Code Mode scripts, read nested call results from `result.content`
  instead of `result.output`. Structured values remain in `result.data`.

## 2.7.1 - 2026-12-13

### Changed

- The Web UI shows each recorded Exec command's exit code and the number
  of file changes applied, when available. Expand a command to see saved
  output excerpts. A nonzero exit can still leave changes on disk.
- The activity timeline uses icons for different tools. An unsuccessful
  action keeps its icon and shows a short status. The Exec icon now stays
  on one line, including on narrow screens.
- SUPER now prompts the model to mention confirmed changes and where
  they happened in the final answer, even when the original request was
  a question.

### Fixed

- On macOS, opening a single HTTP or HTTPS link in a selected application
  now sends the link to the app even when it is already running.
- On Windows, Runtime now records why it could not prepare a private
  folder. The same permission checks still apply.

## 2.7.0 - 2026-12-12

ABot 2.7.0 adds project file restoration, experimental Code Mode and
better handling of long conversations. Sandboxed commands can now save
changes to the agent work folder in conversations without a project.

### Added

- Restore individual project files from the local Web UI. Preview a saved
  version before restoring it. Git projects also have restore points from
  the start of a turn, and restoring a file preserves its staged changes.
- Enable experimental Code Mode per Execution Agent model profile. In
  interactive Full and Full+ requests, the agent can use a sandboxed script
  to chain eligible plugin reads and return just the data it needs.
  Plugins can describe structured results and mark reads that require a
  direct call.
- The Execution Agent can search retained tool output and read selected
  lines, including after earlier results have been compacted.

### Changed

- The Execution Agent ranks tools on demand and keeps related operations
  available when a selected tool needs a reference from an earlier read.
  Older tool results are compacted first, leaving room for recent output.
- SUPER runs Workers in the order the Planner already selected. The Planner,
  Workers and Reviewer can reuse verified summaries of earlier results.
  The Reviewer receives shared execution evidence once and preserves room
  for observations made after compaction.
- Sandboxed commands sync file changes and empty directories back to the
  selected project or agent work folder. A command can edit and rename a
  file in one step. Changes can overwrite concurrent edits and persist even
  after a nonzero exit. Automatic sync no longer merges, queues changes for
  review or creates per-file restore points.
- Onboarding groups bundled plugins into pages and remembers selections made
  before setup finishes.

### Fixed

- Show the model a relative folder when a sandboxed command can work in
  the project or agent work folder. This helps prevent commands from
  using a host path that does not exist inside the sandbox.
- Speed up file preparation on macOS and Windows. Each sandboxed command
  still gets a fresh, filtered copy of the current files.
- Reduce the startup delay for the first command after the Windows sandbox
  has stopped. The account check still runs without privileges.
- Edit existing files in place, including files on a Windows drive mounted
  in WSL that does not store the executable bit.
- Fix a sandbox error that prevented Python from opening script files
  with `python3 script.py` on Linux and Windows.
- Preserve the selected operation, target file and working directory when the
  Execution Agent asks the model to correct misplaced or invalid arguments.
- Deliver partial final answers when a provider reaches its output limit and
  show the cutoff in the Web UI.
- On macOS, preserve extended attributes when editing a file in place.
- Show which sandbox edits reached the project. For changes sent to
  review, show which ones are available as a patch. If a save cannot be
  confirmed, the file panel asks the user to check the original.
- Keep Gmail morning searches within the original local time window across
  pages. Preserve Memory editor conflicts and keep Escape inside the editor.

## 2.6.0 - 2026-12-03

ABot 2.6.0 adds a command sandbox and improves how SUPER and the Execution
Agent use limited model context during longer runs.

### Added

- An optional command sandbox for EXEC and SYSTEM on macOS, Linux and Windows.
  Approved commands run without network access in a workspace containing
  eligible project files. Setup and optional helper updates are available in
  the Web UI.
- Anthropic model connections with structured tool output and optional prompt
  caching for Execution Agent decisions.
- Local Spaces for discussions between people and agents. Home also offers
  independent read-only Gmail and Google Calendar connections with inbox and
  calendar previews. Gmail can resume a pending read after the user reviews
  Google's consent request in chat.
- One-time Socket enrollment tied to the computer's signing key, and a single
  QR code to pair a compatible phone with both Socket and Runtime.

### Changed

- Save eligible files created or updated by approved sandbox commands to the
  selected project. Chat groups files by folder and offers downloads when
  working without a selected project.
- Start with one compaction call per SUPER source when it fits. Larger sources
  use multiple windows. The Worker sizes its checkpoint for the next decision.
  The Planner can shorten selected sibling reports while retaining tool receipts.
  Repeated reports and identical observations take up less space.
- Compact older Execution Agent results first so new tool output stays readable
  when it fits. Edit references survive compaction, so the agent can still edit
  a range it has read or insert text after it while preserving surrounding text.
- Home shows recent Gmail messages with a local unread count. The Calendar
  card highlights the next event and opens the agenda for a selected day.
- Keep authorized tools discoverable in smaller Execution Agent context
  windows and load their detailed instructions on demand. SYSTEM lists
  desktop and shell tools separately and presents shared guidance once.

### Fixed

- Update the Runtime and bundled Host Companion to `ws` 8.23.0, which fixes
  a WebSocket memory exhaustion vulnerability. [GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr)
- Repair invalid Execution Agent decisions on Anthropic with a smaller
  provider-enforced schema when the full decision schema exceeds its limits.
- Retry OpenAI API compaction with a smaller batch when its response reaches
  the output limit. Accept checkpoint lists beyond the suggested item count
  when they fit the token budget.
- Skip automatic compaction when the complete model input fits, including
  when writing a file. The Execution Agent distinguishes an input limit from
  truncated file output and can retry a truncated decision once if a shorter
  input makes more room for the response.
- When an Execution Agent checkpoint is too large for the next step, shorten
  individual source summaries or use marked excerpts and measure the input
  again. Retry smaller source slices when compaction output is cut short.
- Keep Supervisor Skill reads paired with their results during compaction.
- Retry a provider's native token count once if the connection resets before
  response headers arrive. Retry tool preparation once after a step timeout,
  before running the selected tool.
- Keep the Runtime running if local search cannot stop its helper process.
- Retry a transient Windows file-access error when reading the memory lock
  owner during concurrent access.

### Upgrade notes

- Ask, Full and Full+ continue to control command approval. The sandbox applies
  to shell commands. Desktop actions such as launching apps and using the
  keyboard or mouse still act on the usual desktop.
- Remote commands require a compatible Socket, a compatible app and a paired
  phone. The local Web UI can run independently.

## 2.5.0 - 2026-11-25

ABot 2.5.0 adds persistent Agents and managed local llama.cpp servers, improves
connection management, and strengthens model recovery and file authoring.

### Added

- Persistent Agents with separate conversations, reusable work sessions,
  schedules, bounded delegation, shared budgets and durable progress.
- Agent management, recent activity, floating chat windows and delegated
  approval navigation in the Web UI, with remote access and notifications
  through compatible Socket clients.
- ABot-managed llama.cpp setup for supported macOS, Linux and Windows hosts,
  including local GGUF discovery, multiple chat models, optional embeddings,
  startup preferences and idle model sleep.
- Runtime-owned Socket connection setup with bundle import or manual entry,
  explicit environment binding, and persistent pause, resume and forget actions.
- Grouped in-app notifications for model timeouts, reasoning rejections and
  parameter omissions, with recurrence counts and configuration guidance.
- Optional per-model OpenAI reasoning summaries.

### Changed

- Reduce SUPER model calls by combining compatible internal decisions and
  reusing exact tool-result summaries while retaining separate response authoring.
- Stabilize opt-in OpenAI Execution Agent prompt-cache prefixes while keeping
  live context, current capability scope and the latest tool exchange available.
- Calculate missing OpenAI output allowances from known model capacity and
  remaining context while preserving explicit settings and omissions.
- Present Home service connections as consistent cards with management dialogs.

### Fixed

- Retry a recognized interrupted provider stream once within the original
  model-step deadline, preserving cancellation and settled results.
- Preserve Agent conversation context, in-flight user corrections, work receipts
  and delegated approvals across continuation and restart.
- Reconcile shared Agent budgets and late usage without treating unknown usage
  as zero or losing access to saved work.
- Preserve EA file revisions through authoring, return fresh references after
  successful range edits, and enforce generated-content limits consistently.
- Allow EA file authoring to request scoped observation tools, preserving its
  original assignment through continuation and saved approval state.
- Preserve plugin error codes, permission denials and bounded payload failure
  diagnostics, and show readable role failures in the interface.
- Retain filesystem observations in failed EXEC results and preserve the chat
  Git drawer across interface updates.
- Improve managed llama.cpp settings recovery and Windows storage diagnostics.

### Upgrade notes

- Managed llama.cpp setup uses existing local model files and does not download
  models. Linux and Windows managed binaries are CPU-only x64; macOS supports
  arm64 and x64.
- Socket access requires a compatible Socket installation and client. Forgetting
  a local connection removes its saved credential but does not revoke it at
  the server or unpair the phone.
- OpenAI reasoning summaries remain opt-in. Explicit output-token values and
  explicit omission retain their existing behavior.

## 2.4.0 - 2026-11-17

ABot 2.4.0 adds dedicated Execution Agent file operations and model parameter
profiles, restores conversation-specific model settings, and improves SYSTEM
guidance, setup recovery and conversation feedback.

### Added

- Dedicated Execution Agent plain-text reads, file creation and edits bound to
  an explicitly observed range, including UTF-8 byte windows and a default
  120-line preview.
- Model sampling and reasoning controls with explicit values, omission and
  inheritance, capability-aware editing, optional recommendations and local
  parameter profiles.
- Conversation-list working indicators and Copy actions for user messages.
- Optional executable-resolution metadata for discovered applications on
  supported Windows, macOS and Linux execution hosts.

### Changed

- New model setup leaves unspecified sampling controls to the provider;
  existing saved profiles retain their settings.
- Increase EXEC command capacity from 8,192 to 24,576 characters, including
  approval and activity presentation.
- Clarify Skill applicability, preserve complete EA discovery descriptions,
  and distinguish readable Skills from capability-provided instructions.
- Provide SUPER with argument documentation for selected plugin invocations
  and give SYSTEM capability-specific command, application and desktop guidance.

### Fixed

- Restore each conversation's recorded model and reasoning settings without
  replacing explicit choices for the next message or the new-chat preference.
- Preserve image attachments and drafts during passive model restoration,
  and reject incompatible submissions with explicit feedback.
- Recover existing configuration after setup errors, report malformed JSON
  without exposing its contents, and distinguish verified Ollama embedding
  models from unverified candidates.
- Preserve valid project working directories through SUPER delegation.
- Ground SUPER final-response guidance in current runtime state and settled
  results when earlier recommendations conflict.
- Improve resumed-approval activity, SPARK failure presentation, conversation
  title fallbacks and feedback when no history is eligible for compaction.

### Upgrade notes

- Existing model settings remain readable and are not automatically migrated.
  Recommendations require explicit inheritance or Apply recommended; applying
  recommendations changes the editor draft until saved.
- EA file-range references belong to their current request and file revision.
  Read a fresh range after editing. Saved automations depending on the previous
  EA read contract must be republished through the existing dependency check.
- Request-bound EA capabilities can be granted to automation Agents but cannot
  run as standalone automation Tool steps.
- Optional application executable metadata requires an updated Companion on
  Companion execution hosts. Existing compatible Companions continue without
  that metadata; updating Runtime does not update the Windows Store package.

## 2.3.1 - 2026-11-14

### Added

- Web UI `/compact` for idle sessions, preserving original messages and context
  budgets.
- Recoverable tool approvals and SPARK companion chat for compatible Bridge
  clients, using Runtime-owned state, model settings and permissions.

### Fixed

- Improve recovery from invalid Ollama structured output by disabling thinking
  only for schema-repair attempts, preserving initial-call settings and existing
  retry limits.
- Restore approval delivery after reconnects and retain saved waits across
  Runtime restarts.
- Keep reconnect backoff across registration failures until registration succeeds.
- Reduce memory use by coalescing cumulative response and thinking snapshots
  while preserving lifecycle events and ordering.
- Validate explicit reasoning controls before saving new or updated schedules.
- Retry once with the OpenAI provider's default reasoning after an explicit
  unsupported-effort rejection, in token counting, chat and raw responses.
- Expose sanitized path-rejection diagnostics and clarify offered tools'
  filesystem boundaries without changing permissions.
- Close interrupted composer commands without rerunning them, and preserve
  completed status across history refresh and replay.

### Upgrade notes

- Bridge approvals and SPARK require compatible relay and client versions.
  Legacy behavior remains available; old live-only approvals are not converted.
- SPARK Bridge support covers chat, not management or proactive activity.

## 2.3.0 - 2026-11-09

ABot 2.3.0 introduces SPARK HOME, improves model and provider management,
and preserves more useful context across longer conversations and local model
chat templates.

### Added

- Generate and calibrate SPARK HOME explicitly in an isolated workspace, with
  reusable dashboard and management widgets, actionable approval waits,
  cancellation, and bounded resource reads.
- View native live system metrics from HOME, with host and container scope
  reflected in the reported readings.
- Inspect and act on memory candidates from the knowledge interface.
- Select a provider before a model, manage saved provider connections, and see
  model routes and SPARK provider details in the interface.
- Resize chat panels and choose an embedding provider explicitly when setting up
  Continue with ChatGPT.

### Changed

- Newly created Ollama and llama.cpp model profiles default to temperature zero;
  existing configured profiles keep their settings.
- Ollama decision calls use the configured output budget without an additional
  fixed token cap.
- Built-in Skills have clearer display names with their intended casing.
- Computer Use and web-fetch guidance more clearly describe desktop interaction
  and source retrieval.

### Fixed

- Require the connected Companion's computer-access and protected-result
  capabilities before reporting readiness, and show compatible-update guidance
  without implying that a Microsoft Store update is already available.
  Preserve existing pairing.
- Use OS process identity for new Runtime and Scheduler leases so a reused PID
  after restart does not retain stale ownership. Keep live owners and
  conservatively retain leases for live PIDs with missing or unverifiable
  identity.
- Avoid duplicate copies of exact tool output in Worker and compaction input,
  preserving canonical receipts, distinct summaries, and source identities.
- Size SUPER compaction windows by measured model budgets and reuse saved
  summaries while the full continuation fits, reducing repeated compaction.
- Reuse verified child tool evidence on Supervisor return and limit Reviewer
  compacted evidence to executions in the declared review scope.
- Preserve settled tool history, recalled memory, and Supervisor evidence through
  procedure decisions and final response authoring.
- Retain SUPER compaction evidence within measured input budgets and defer
  handoff compaction until continuation admission requires it.
- Preserve system instructions and producer-scoped context through llama.cpp
  chat templates, recheck the counted layout before dispatch, and recognize
  Jinja template refusals returned as HTTP 500 responses. Template inspection
  honors the original request lifetime and supports bounded diagnostics.
- Keep model-picker keyboard focus stable during catalog refresh, make HOME
  widget layout and lifecycle more reliable, and stabilize thinking updates.
- Identify blocked project entries accurately and handle non-UTF-8 search paths
  portably.

## 2.2.1 - 2026-10-31

### Fixed

- Continue with ChatGPT now uses provider-specific input estimates, avoiding
  unnecessary compaction and rejection of fresh requests that fit the configured
  context window. Explicit estimation settings, context limits and reserves are
  preserved; estimates remain distinct from provider-reported token usage.
- A structured ChatGPT context-capacity rejection can trigger one additional
  compaction cycle and retry the same model call before accepting a decision.
  Recovery rebuilds eligible evidence from its original sources, requires a
  smaller input within budget, and preserves cancellation and the original
  attempt deadline. Completed tools are not executed again. Other providers
  retain their existing admission and failure behavior.

## 2.2.0 - 2026-10-30

ABot 2.2.0 adds Continue with ChatGPT, expands Resources and introduces Git
change previews and confirmed Runtime cleanup. It improves progress reporting,
context compaction and notifications, preserves tool evidence across longer
conversations, and strengthens steering and request isolation.

### Added

- Connect local installations with Continue with ChatGPT during onboarding or
  model setup, and manage connected accounts and available models in the Web UI.
  Local Docker installations use the loopback-published Web UI port for sign-in
  callbacks on macOS, Linux and Windows.
- Index DOCX documents in Resources without enabling Document Reader. The new
  document-text plugin SDK also provides bounded DOCX, PPTX and XLSX extraction.
- Opt in to adding supported new chat uploads to Resources automatically, using
  their existing stored files. Choose Flexible, Balanced or Strict source matching.
- Execution Agent can publish optional progress messages during continuing work,
  including SPARK Chat.
- View current Git changes from successful file-action previews, with a
  project-wide changes panel on wide screens.
- Enable optional OpenAI prompt-cache optimization for Execution Agent decisions.
- Discover installed Ollama models during setup, assign profile labels and
  inspect the installed version with `abot --version`.
- Show live context-compaction progress for active requests and conversation
  history, including processed sources or turns, bytes, processing and budget-check
  stages, and time since the latest update.
- Reset the selected Runtime environment's conversations, SPARK history and
  uploaded files, or clear its current runtime log and rotated archives, through
  separate confirmed Web UI actions.

### Changed

- Chat combines progress messages, tool actions and role activity in one
  chronological timeline that collapses after a completed answer.
- The browser-tab icon indicates unread notifications. Reading a conversation
  synchronizes its reply notifications while explicit Mark unread is preserved.
  Notification history is limited to 1,000 records and 90 days per store.
- Resources read activity shows returned ranges, continuation reads and whether
  more text remains. Source selection and settings dialogs are clearer.
- Execution Agent retains settled tool observations in session history and
  compacts them with the surrounding conversation. Decision controls and payload
  authors receive bounded passive references instead of duplicate history.
- SUPER receives selected Skills during procedure selection and delegation,
  and gathers required source evidence explicitly instead of automatically
  loading related files.
- Resources prioritizes complete registered file names and sequences of at least
  two consecutive words from a file name, even below the content-similarity
  threshold. Requested file lookups use explicit listing, search or reads when
  automatic matches are absent; background matches alone do not require action.
- SPARK's assistant transcript shows ongoing Execution Agent updates and the
  final answer, with actionable approval cards kept separate.
- SUPER retains ordered compaction drafts directly when they fit the digest and
  model-input budgets, avoiding unnecessary model merge calls.
- Skill discovery prioritizes Skill identities before shortening descriptions,
  keeping more entries discoverable within the existing context budget.

### Fixed

- Keep ChatGPT connection forms responsive after account-loading failures and
  during sign-in polling. Show local-connection restrictions without repeatedly
  loading accounts or replacing unrelated setup inputs.

- Steering returns an active SUPER Worker to its exact caller at a safe boundary,
  preserving settled evidence. Stale approvals cannot authorize execution, and
  Planner can retire the unfinished remainder of its plan.
- Preserve selected dependency observations through SUPER handoffs and bounded
  edits, deduplicate compaction sources and reuse matching checkpoints.
- Reject malformed DOCX XML and incomplete extraction before publishing a
  Resources index.
- Validate initialization candidates before writing active configuration, and
  report unsupported CLI providers and startup failures clearly.
- Reject truncated OpenAI streams and refusals, and retain structured function
  results delivered in completed stream items.
- Preserve actionable provider and model-output failure explanations in saved
  conversations and replay. Present blocked outcomes and execution roles accurately.
- Prevent overlapping requests within one session before history, model calls or
  tools begin. Rejected drafts are preserved; other sessions can run concurrently.
- Reduce memory pressure when refreshing active conversations by loading request
  replay from the matching session and sharing overlapping file reads, while
  preserving access checks and fresh replay.
- Preserve complete SUPER compaction handoffs through saved checkpoints when
  they fit the measured token budgets.
- Retry Execution Agent compaction once from the original evidence when a smaller
  result still exceeds the available input budget.
- Rebuild stored-memory and unexpired learning-candidate embeddings together when
  switching embedding models. Preserve candidate identity, evidence and retention
  deadlines, and reject capacity failures without partially replacing the index.
- Mark approval notifications read after an accepted approval or rejection, and
  automation notifications after viewing the corresponding report in Studio or
  chat. Hidden reports and background fetches do not count as viewing.
- Exclude approval controls from SPARK unread counts and remove repetitive generic
  processing rows from conversation activity.

### Upgrade notes

- ChatGPT sign-in requires the Runtime and browser on the same computer; WSL
  requires localhost callback forwarding. Remote and Bridge sign-in are not
  supported. Configure embeddings separately; this provider has no exact input
  token counting or automatic fallback to API billing.
- Automatic upload indexing defaults off and does not backfill older attachments.
  Indexed uploads remain linked to chat-owned files; deleting those files can
  make their Resources entries unavailable.
- Resources defaults to Balanced matching (0.6), including existing stores without
  a saved mode. The previous threshold was 0.35, so fewer content-only matches may
  be returned. Flexible matching (0.3) broadens retrieval without reindexing.
  File-name matching also needs no reindexing, but still requires a compatible
  ready index and available embedding provider; it does not change similarity scores.
- Resources adds DOCX support only; PPTX and XLSX extraction in the shared SDK
  does not make those formats available in Resources. OCR is not included.
- Git previews compare current files with Git HEAD, not the historical change
  made by an individual action. They require Git and a project on the Runtime
  host; Bridge and Companion-only roots are not supported.
- Prompt-cache optimization defaults off and applies only to supported OpenAI API
  models and Execution Agent decision calls.
- Integrations should handle `session_busy` and `session_awaiting_approval`:
  HTTP 409 from the Web API, or a failed event through Bridge. Completed results
  may include `disposition: "blocked"`; role and tool events may include
  `presentationRole`. Existing canonical roles and event names are preserved.
- Runtime reset actions require the local Runtime backend and are unavailable in
  Bridge mode. Session reset permanently removes conversation uploads and attached
  schedules, including SPARK history and uploads. Standalone automations and their
  retained inputs, long-term memory and learning settings are preserved; SPARK can
  receive new messages afterward. Reset requires idle execution and verified,
  separate environment storage; session reset also requires resolving pending
  approvals. Log clearing preserves shared service logs.

## 2.1.0 - 2026-10-26

ABot 2.1.0 adds personal Resources for Execution Agent, improves context
compaction and delegated-work continuity, and refines navigation, scheduling
activity and source management.

### Added

- Manage a personal source library in Resources using existing local text files
  and text-bearing PDFs, with a saved embedding profile, background indexing,
  semantic search and bounded reads. Execution Agent can discover and read ready
  sources across conversations without enabling long-term memory.
- Select supported files from a folder in one batch and manage source status,
  filters and indexing settings. Removing a source leaves the original file
  intact. Changed or missing sources require explicit re-indexing or relinking.
- Home surfaces source problems with actions to reindex, relink a file, review
  the source or open embedding settings. Source health checks exclude changed or
  missing files from model discovery and source lists.
- Offer a scoped timeout increase when a model step reaches its deadline.
  The suggestion doubles that step's limit, applies through a restart when the
  Runtime is idle, and remains available when reopening the conversation.
- Tools can require explicit approval based on the current execution target,
  with captured identities and revision checks preserved across approval resume.
  Existing synchronous execution-binding adapters remain supported.

### Changed

- Resources retrieval is available only to Execution Agent when a compatible
  ready index exists. SUPER, Planner and Worker do not receive Resources tools
  or the Information Basket Skill. Historical conversation records remain readable.
- SUPER Worker assesses completed evidence and remaining work in a separate
  stage before selecting its next action.
- SUPER uses independent staged RAW context compaction, processing bounded
  source windows before merging retained evidence and continuation state.
- OpenAI Execution Agent decisions and semantic compaction use native structured
  function output while retaining the existing result schemas and validation.
- Execution Agent preserves completed child-call results in their original
  call/result order through decisions, responses and compaction.
- Execution Agent decision and response steps use a 90% soft compaction threshold;
  output and safety reserves can still require earlier compaction. Other steps
  retain their existing threshold.
- Project inspection starts with a flat overview and returns cursor-based pages
  of at most 40 entries and 4,000 characters. Changed listings invalidate cursors,
  and oversized traversals require a narrower target.
- Sidebar groups load conversations independently, with five initial
  conversations per project and pinned conversations outside those page limits.
  Compact navigation adds overflow controls and keeps focused items visible.
- Unread conversations use a compact status dot with counts retained in
  accessible labels and hover text. Dragging the floating SPARK launcher onto
  navigation docks it there.
- Chat activity identifies schedule operations and Resources searches and reads.
  Resource labels show bounded source names and result counts.
- Tool-result presentation can extract bounded scalar metadata from JSON-string
  outputs without changing the canonical result or model-visible evidence.

### Fixed

- Finish active context compaction before applying steering so the new
  instruction retains coherent history. Explicit cancellation still stops work.
- Retry nonreducing Execution Agent compaction once from the original sources
  with minimal guidance and a measurable size target.
- Preserve sidebar conversation membership and ordering when restoring loaded
  groups and session-list pages.
- Require approval when FULL modifies a FULL+ schedule, and reject schedule
  mutations whose captured target identity or revision has changed.
- Contain Worker evidence-stage failures and empty delegated SUPER compaction
  output within the existing failure boundaries.

### Upgrade notes

- Resources requires an embedding profile and supports text and text-bearing
  PDFs; OCR and Office formats are not included. Browser file drops do not
  upload contents: link files on the Runtime host.
- Project-inspection consumers should follow data.pagination.nextCursor until
  hasMore is false. The default depth is now 0 instead of 3, with 40 entries per
  page instead of the previous 200-entry default.
- Existing EA checkpoints without child-call ordering metadata retain their
  prior passive summaries. Source-health validation preserves saved conversation
  evidence and does not require a stored-schema migration.

## 2.0.0 - 2026-10-24

ABot 2.0.0 improves continuity through context compaction and steering, adds
llama.cpp and saved embedding profiles, and refines the Web UI and project
management. See the upgrade notes below before changing versions.

### Added

- Delete a project from the sidebar without deleting its files or conversations;
  retained conversations remain available outside that project.
- Choose Harbor, Midnight, Graphite, Onyx Soft, Onyx or Onyx Steel in Appearance, with
  live palette previews and an explicit Apply action. The saved choice is shared
  across the installation; cancelling restores the saved palette.
- Choose icons only or icons and text in Appearance. Compact navigation narrows
  the entire sidebar, including its brand, environment picker and docked SPARK.
- Connect llama.cpp chat and embedding servers through CLI or Web setup, with
  provider-side input token counting for context admission. ABot connects to an
  existing server; it does not install or start one.
- Configure llama.cpp thinking token budgets independently of reasoning depth,
  including per-mode limits and explicit Off. Preferences are supported in chat,
  SPARK, schedules and automation agents.
- Add embedding connections from Memory settings and manage named profiles as
  selectable cards. Saving a profile is separate from testing and enabling it.
  Unused profiles can be removed without deleting connections or stored memories;
  the profile configured for memory is protected.
- Include an optional explanation when rejecting a tool approval from chat or
  Home, so the agent receives the reason for the rejection.
- Discover the built-in What Can I Do? Skill for guidance on ABot's supported
  uses and the distinction between those uses and currently available tools.

### Changed

- Project collapse choices persist per environment across refresh and reopening.
  Sidebar search expands matching projects temporarily without overwriting those
  choices.
- Destructive actions and unsaved changes use consistent in-app confirmation
  dialogs, with keyboard cancellation and focus restoration.
- Memory retrieval appears inside the agent bubble as one compact status row
  per request. The latest event replaces the earlier status, including failures.
- Workspace headers share compact sizing and title styling across pages.
- Skill reads use a compact inline row with a shared icon and label, retaining
  Skill names, recorded details and failure states.
- SPARK chat uses simpler messages, a compact composer and quieter handoff
  actions, with colors that follow the selected workspace palette.
- Supervisor separates the initial decision to answer or perform work from
  delegation, using bounded conversation and memory context. Final-response
  guidance emphasizes settled results and accurate completion claims.
- Execution Agent selects ranges and other controls directly for ordinary
  observations. It gathers related source evidence explicitly instead of
  automatically receiving files merely because they appeared earlier in the run;
  an editor still loads its selected target.
- Execution Agent compaction guidance prioritizes exact identifiers, interfaces
  and their relationships, and treats summaries as records rather than new plans.
  Continuation guidance favors reusing sufficient evidence. Technical Work
  guidance avoids redundant reads and unrequested browser interaction tests.
- Input-token failure diagnostics distinguish failure phases and retain bounded
  upstream status and transport error codes without logging prompts, credentials
  or response bodies. Counting and retry behavior are unchanged.

### Fixed

- Sidebar project grouping avoids repeated scans of deleted project IDs as the
  deletion history and loaded conversations grow.
- Supervisor Skill selection excludes already-read catalog entries and retains
  its selection boundary across continuation and approval handling.
- Compacted tool output is no longer restored through duplicate supervision
  summaries in either Execution Agent or Supervisor/Worker context.
- Steering an Execution Agent request preserves eligible compacted evidence
  while applying the new instruction, instead of restoring the full raw history.
- Switching conversations preserves loaded session-list pages and scroll
  position, including when selection saves refresh shared preferences.
- Newly configured OpenAI profiles use a five-minute literal tool-payload
  timeout through CLI setup, model addition and Web onboarding. Explicit
  template timeouts are preserved; existing profiles are not migrated.
- Project inspection reports a missing target directory explicitly instead of
  a generic project-orientation failure.

### Upgrade notes

- Integrations that supply their own `RuntimeEnvironmentServices.projects`
  service must implement the new `catalog()` and `delete(projectId)` methods.
  The built-in project service already provides them.
- Existing project registries remain readable. Creating or deleting a project
  writes the new versioned registry format. Version 1.9.0 cannot read that format;
  preserve a backup of the environment's `projects/registry.json` before upgrading
  if you may need to return to 1.9.0.
- Existing model profiles keep their configured timeouts. The new OpenAI
  tool-payload timeout defaults apply when configuring a new profile.

## 1.9.0 - 2026-10-19

ABot 1.9.0 adds reusable personal Skills and a dedicated Skills workspace,
improves Studio run history, and strengthens continuity during longer tasks.

### Added

- Discover and read built-in Skills for ABot Studio, Computer Use, Skill Creator
  and Technical Work when their guidance is relevant. Skills can be read by name
  or ID, with up to eight documents in one call.
- Ask ABot to create or update personal Skills for recurring tasks. Saved Skills
  are shared across conversations and models within the same Runtime environment;
  concurrent edits are checked to prevent overwriting another saved revision.
- Manage personal Skills in a new Web UI workspace: create, edit content, archive
  and restore. Built-in Skills remain read-only, and archived personal Skills are
  excluded from new discovery and reads.
- Expandable Supervisor cards show the objectives of delegated work, and Planner
  cards show returned results or failures. Recorded details remain available when
  reopening the conversation.

### Changed

- Studio run history supports status and calendar-date filters, 50-record pages,
  automatic loading while scrolling, and a Load more button. Navigation preserves
  the loaded history, and Run or Run again refreshes it before opening the report.
- Supervisor can read Skills directly and pass captured guidance through planning,
  execution, review and completion audits, including after context compaction.
  Ordinary Skill reads no longer require per-action approval in ASK mode;
  explicit tool blocks, forced approvals and write permissions still apply.
- Supervisor now handles requested personal Skill creation and updates directly,
  using relevant conversation, attachments and completed work as source material.
  Updates retain the complete existing document and checked revision through
  context compaction; approval resume saves the previously prepared content.
- Shorter agent instructions and deduplicated tool-result content reduce repeated
  context. Guidance emphasizes reusing established results, preserving task
  requirements and respecting later user instructions, including requests to stop.
  Missing evidence is distinguished from work the user still requires.
- Technical Work guidance favors focused implementation and verification, with
  broader browser or UI testing reserved for explicit requests. Computer Use
  guidance calls for explicit approval before discovering, observing or controlling
  a computer, while retaining approval already given for the same target and task.
- Newly configured Ollama profiles receive tailored defaults for token estimation
  and context compaction. Existing profiles are not automatically changed.

### Fixed

- Supervisor follow-up tasks retain exact paths to previously created artifacts,
  including directory names that begin with a dot.
- Provider and transport failures in delegated model calls return a failed result
  to their caller instead of automatically failing the entire request.
- Available Skills no longer disappear because of an early context-budget
  estimate. Missing Skill lookups display a clear "Skill not found" activity.
- Context compaction is interrupted when the user updates an active request,
  so continuation uses the current input.
- Switching Runtime environments no longer overwrites the destination
  environment's remembered model selection with the previous environment's model.
- Concurrent Web UI state saves no longer trigger the lock conflicts seen
  on Windows.
- Repeated tool-group selections no longer cause otherwise valid Supervisor or
  Planner delegation decisions to fail validation.
- Context-compaction deadlines are identified as timeouts in failure diagnostics
  instead of being reported as rejected checkpoints.
- Newly initialized environments use a 180-second context-compaction timeout
  instead of the general 90-second step timeout. Newly configured OpenAI profiles
  receive a five-minute compaction timeout through CLI or Web setup, unless the
  template specifies one. Existing runner and model configurations are not
  automatically migrated.

## 1.8.1 - 2026-10-14

ABot 1.8.1 improves request reliability, memory-informed decisions, tool discovery
and planning, with a more compact Home experience on smaller screens.

### Changed

- Execution Agent can return an eligible short answer and memory candidates in
  one model call. Automatic long-term memory is prepared before its first
  decision and reused through tools, steering and saved approval resume.
- Supervisor receives automatic long-term memory before its first routing
  decision and retains that reference through the existing request lifecycle.
  Explicit memory recall remains available in both execution modes.
- Execution Agent, Supervisor and Planner use a compact, group-first tool
  catalog with exact plugin/tool membership and optional short plugin
  descriptions. Detailed operations appear after the relevant group is opened.
- Supervisor chooses an available Planner when remaining execution requires
  multiple steps across at least two different tools. Planner guidance is
  streamlined while preserving requested tools and Worker execution ownership.
- Home uses compact widgets at widths up to 1440px, with previews for activity,
  conversations, approvals, runs, automations and computer access. Opening a
  widget shows its existing live panel in a scrollable dialog; wider screens
  retain the full layout.
- The interface displays the existing Fast reasoning mode as Low. Stored and
  API values, effort mapping and defaults remain unchanged.
- Refresh the README around practical local workflows, Execution Agent,
  Supervisor and Studio, with clearer Windows support boundaries.

### Fixed

- A steering update arriving during saved tool-approval resume no longer fails
  the request. The original approval or rejection is preserved, superseded
  execution is fenced, and the update reaches the existing continuation once.
- An abrupt Ollama disconnect during streamed output no longer crashes the
  Gateway by attempting a second HTTP response. The request fails explicitly,
  partial output is not accepted, and the same process can serve later requests.
- EA no longer loses its direct-answer option because of a conservative context
  estimate. Actual context admission, provider token counting and compaction
  still enforce the configured limits.
- Initial EA memory preparation preserves supported conversation text and
  attachments, filters request-local tool evidence, and ignores undeclared
  memory-reference fields before saving context.
- Compact Home widgets preserve live component state, drafts, actions and focus
  when opened and closed. Computer previews include accessible name and OS
  descriptions, and opening SPARK chat focuses its input.

## 1.8.0 - 2026-10-12

ABot 1.8.0 adds native Windows support to the Runtime library and its bundled
public plugins, installation-wide Web UI preferences and queues, and improvements
to model output handling, tool evidence and conversation controls. Native Windows
support is included in the library release; desktop and Microsoft Store packaging
remain a separate release path.

### Added

- Run all bundled public plugins on native Windows, including filesystem access,
  command execution, local search, document reading, code and project inspection,
  memory and web access. Existing permissions and approvals still apply. SYSTEM
  supports local commands and application listing/launching; native Windows
  desktop observation and input (`computer_*`) remain unavailable. See
  [native Windows plugin support](docs/plugins.md#native-windows-plugin-support)
  for operation-specific requirements and limitations.
- Declare plugin compatibility with the Runtime host's operating system. The
  loader checks compatibility before loading plugin code, and plugin views explain
  unsupported platforms while preserving saved selections and configuration.
- Collect SPARK activity locally on native Windows without Companion pairing,
  with explicit collection consent and the existing permission, schedule and
  Start/Stop controls.
- Save Web UI preferences and Send next queues with the ABot installation across
  browsers and local server addresses. Ordinary unsent drafts remain local to
  their window.
- Extend the plugin SDK with bounded native Windows file reading and
  `mutationSuccessResult()` for changes already confirmed by the owning plugin.

### Changed

- Reasoning selectors in Chat, Schedules, SPARK chat and Studio now reflect the
  active model's reasoning-control permission. Chat offers a compact prompt to
  enable it immediately when idle or save it for the next Runtime start.
- OpenAI capability controls use native function calling with the existing
  validation, permission checks and execution authority.
- Execution Agent context avoids repeated capability descriptions and work-plan
  schemas, with clearer capability selection and Planner handoff guidance.
- Provider failure diagnostics retain bounded partial responses and stream
  timing details, including when the provider fails before completing a response.
- Memory review markers retain only the latest reviewed revision of each memory,
  are bounded to 200 records per environment, and retire confirmed deletions.

### Fixed

- OpenAI decisions and file payloads use the final answer without preceding
  commentary, reject incomplete responses, and finish at accepted completion
  events without waiting for the connection to close. FAST mode no longer applies
  a separate output limit that could truncate otherwise valid results.
- Ollama provider errors and missing completion markers fail explicitly instead
  of allowing partial output to be accepted as complete.
- Execution Agent decisions and replies use the Runtime's recorded tool outcome
  and exact result evidence. Pending approvals retain their original tool evidence
  when restored after an upgrade.
- Steering reaches the owning request after a saved approval wait, with consistent
  conversation controls during request-state transitions.
- Chat, Home and SPARK share ownership of complete drafts and submissions. Text
  and files stay with their originating conversation during navigation or a
  rejected send. Unconfirmed sends remain separate for explicit manual review;
  ordinary sends do not wait for unrelated preference writes.
- Model and connection setup recover interrupted configuration changes, and
  context-window errors appear beside the relevant setup field.
- Native Windows file operations preserve protected access and storage metadata,
  coordinate writes across path case variants, and clean interrupted writes.
  Memory operations handle Windows lock contention; EXEC cancellation contains
  descendant processes and SYSTEM commands use the authorized working directory.
- File creation guidance distinguishes files from directories and ordinary edits
  from complete replacement. An existing file blocking a parent path reports a
  clear directory error.
- SYSTEM and Companion protect observed content before delivery by masking
  detected secret indicators and withholding associated desktop images.
- Closing SPARK cancels pending openings without late navigation or focus changes.
  SPARK excludes the ABot desktop application from collection and its application
  controls.
- Marketplace installation links on macOS handle the native URL event and open
  the paired Runtime's plugin review screen. Installation still requires review
  and confirmation.

### Upgrade notes

- Existing browser-only preferences and Send next queues start fresh once;
  conversations, memories, configuration and read status are retained. Tool
  permissions default to Ask until explicitly changed.
- Every installation, including existing installations on all platforms, needs a
  one-time SPARK collection acknowledgment. The acknowledgment is retained across
  updates and re-pairing; collection and learning remain separately controlled.
- Update existing Companion installations before using SYSTEM operations that
  require the new host-side secret protection. Unsupported Companion versions
  are rejected before dispatch. Existing Mac connections also need their
  installation-link handler refreshed; see the
  [macOS connection instructions](docs/installation.md#macos).

## 1.7.0 - 2026-10-09

ABot 1.7.0 adds community plugin installation and configuration, per-model tool
access controls, paginated conversations, and guided Windows computer connection
through ABot AI Companion on Microsoft Store.

### Added

- Install community plugins from public GitHub repositories through Plugins.
  Review resolves the chosen source to an exact commit and shows its tools and
  configuration before installation. Discover links to the ABot Marketplace;
  Companion can open `abot://install` links in Discover with the plugin source
  ready for review.
- Configure declared plugin settings and secrets during installation and later
  from Plugins. Values stay local, are shared across environments, and are
  retained after Remove. Apply loads saved values into idle Runtime owners.
- Remove plugins installed through the GitHub installation flow after disabling
  and applying the change to idle Runtime owners. Settings, secrets and plugin
  data stored outside the installed package are retained.
- Restrict plugins and individual tools for each model profile from Models.
  The selected primary profile's restrictions apply throughout the request,
  including delegated roles and approval resumes. Global restrictions still
  apply; toggling a plugin preserves its individual tool choices.
- Paginate session lists, conversation history and SPARK, with
  `webUi.pageSize` defaulting to 20. Older history remains accessible while
  active requests continue.
- Connect Windows computers through
  [ABot AI Companion on Microsoft Store](https://apps.microsoft.com/detail/9PK2FDQQLQS9).
  The guided flow opens Companion with a temporary invitation and requires
  explicit consent before pairing. Paired computers can reopen their saved
  connection or start a confirmed setup again.

### Changed

- Conversation lists use a metadata index instead of loading every conversation's
  full history. Streaming updates maintain the index with bounded writes.
- Computer Access uses shared compact connection cards across Windows, macOS
  and Linux, with clearer connection status and explicit Microsoft Store
  installation and update buttons on Windows.
- Models, Plugins and Operations show summaries specific to the selected page
  and environment, with explicit loading and unavailable states. Configuration
  controls and SPARK action buttons use consistent styling.
- The Web UI and documentation link to the official ABot website at
  `abot-ai.com`; security reports use `security@abot-ai.com`.
- STEER lifecycle diagnostics correlate request-control activity across Web UI,
  Bridge and Runtime without changing steering behavior.

### Fixed

- Local SYSTEM commands retain complete stdout and stderr on disk and deliver
  large text through the existing context admission contract. Output failures
  preserve the process receipt.
- Updated Companion installations transfer large SYSTEM command output in
  verified chunks without repeating execution after transfer failure. Captures
  preserve their configured retention across reconnects.
- Paged conversations preserve saved sidebar order, links to older runs, active
  request activity, live reply order and visible-page read tracking. Failed
  Latest loads keep the current page; programmatic scrolling does not fetch
  extra pages, and direct links work beyond the first session page.
- Web setup reports the effective context-window requirement when model capacity
  cannot cover configured reserves, with actionable feedback on the context field.
- Runtime configuration status and edits resolve absolute configuration paths
  consistently with loading, including paths saved by Web onboarding.
- Computer Access and SPARK wait until onboarding completes. Late responses
  cannot reopen them after returning to setup, while ordinary refreshes of a
  configured environment preserve computer access and the open SPARK conversation.
- Whole-plugin disable and removal use exact plugin IDs independently of tool
  selectors. Reinstall clears only the target plugin's exact disable while
  preserving existing tool restrictions and other plugins' policies.
- Plugin installation, selection saving, removal and rollback coordinate with
  Apply. Removal preserves directories replaced during deletion; reinstall
  clears package-local module caches. The UI reflects active environments and
  pending changes after a partially completed removal.
- Plugin configuration preserves retained values and inherited defaults.
  Failed installation keeps editable settings, changing the source clears secret
  drafts, and redundant default resets do not create unsaved changes. On POSIX,
  local plugin credential files require owner-only permissions. Secret values
  are not returned to the UI.
- Plugin-only Apply can retain an externally managed local model gateway when
  its configuration matches every active Runtime snapshot. Changed or unknown
  gateway configuration still requires explicit service activation.
- Companion pairing serializes invitation setup, requires consent before a new
  grant is consumed, and preserves the matching saved host identity during an
  upgrade. Existing pairings can register Marketplace install links by updating
  Companion without unpairing.
- Studio draft authoring distinguishes substantive text from structured output
  and metadata through compact declarations for selected operations, without
  repeating Studio guidance in ordinary tool descriptions.
- Update `source-map-js` from 1.2.1 to 1.2.2.

### Development

- Synchronize SPARK proactive tests with review and filesystem completion to
  avoid timing-dependent failures.

## 1.6.0 - 2026-10-05

ABot 1.6.0 introduces ABot Studio for reusable automations and a persistent
SPARK conversation. It improves tool execution, context compaction, setup, and
macOS computer access.

### Added

- ABot Studio combines tool and agent steps in sequential and parallel workflows,
  with connected inputs, structured results, reusable saved agents, and starter
  templates for research, documents, development, and operations. Agent steps
  support text or validated JSON results, required tools, acceptance checks,
  and stop-or-skip failure handling.
- Automations support manual runs, schedules, and folder polling with file
  filters and per-file or batch processing. Runs capture the published workflow,
  selected inputs, source snapshots, and resource limits for later inspection.
- Studio provides a visual workflow editor, draft validation, revision checks,
  explicit publication and activation, Full or FULL+ tool permissions, pause and
  stop controls, and archive/restore. Restored automations remain paused.
- Conversations can create and edit connected automation drafts through the
  configured tool catalog. Draft authoring does not grant permissions, publish,
  activate, or run a draft.
- Run views retain step outputs, tool receipts, reports, and recorded effects,
  with source links from Home, conversations, and notifications. Explicit reruns
  use the retained run definition and inputs after confirmation, and recheck
  current permissions and dependencies.
- SPARK has one persistent companion conversation per environment, with its own
  popup, attachments, permissions, and Fast/Reasoning/Deep chat settings. It uses
  the selected Proactive model and starts with Ask permissions. Ordinary
  conversations and their drafts remain independent.
- Proactive suggestions appear in the SPARK conversation. Saved suggestions can
  open a regular work conversation with their retained context. Repeated opens
  reuse the same conversation; opening it does not start work automatically.
- The SPARK launcher can be moved with a pointer or keyboard, and its position is
  saved in the browser. The popup stays within the viewport and respects reduced
  motion settings.
- Computer setup and Home provide separate Screen Recording and Accessibility
  checks and explicit permission requests for the Mac Companion and the active
  Runtime's native SYSTEM route. The CLI adds `abot host permissions` with
  optional requests for each permission. Checks do not start Spark collection.
- Plugin results can declare text fields for context admission separately from
  metadata, with invocation-aware result budgeting. Declared text still follows
  model context limits. The ordinary SDK result allowance increases from 128 KiB
  to 256 KiB, and metadata for declared text remains bounded to 256 KiB.
- Plugin operations can declare `attachmentInput` parameters and accepted MIME
  types for Studio file sources. Explicit single-stage payload schemas reach
  both root and Worker payload authors. Plugin failure results can report
  `interruption: "aborted"` while retaining their original error code.

### Changed

- Web UI workspaces use consistent headers. Notifications opens on Unread and
  separates its inbox and settings into tabs, with paging and clearer empty,
  loading, and error states.
- Studio editing separates draft, execution, and management actions. Step editors
  preserve unsaved changes, support schema-aware inputs, and provide guarded move
  undo and reset-to-published controls. Live updates preserve the selected run,
  expanded details, and scroll position across background refreshes.
- The automation library separates Published automations from Drafts, displays
  each automation's last edit time, and sorts each group and the archive by the
  most recent edit first.
- Schedule opens the first visible job's details and action buttons. Editing
  remains an explicit action.
- SPARK suggestions are read in the companion conversation. The old Home and
  Spark suggestion cards and Keep/Not interested actions have been removed.
  The shared mint spark mascot reflects active work and settles while
  disconnected or awaiting approval; Jobs identifies the persistent conversation
  as **SPARK Chat**. The compact popup hides scheduled-task invocation cards
  while retaining task replies and the normal conversation's schedule view.
- Successful Embedding setup in Web onboarding enables native memory and
  disables the separate Memory plugin in the same configuration save, retaining
  existing plugin data and unrelated preferences. Skipped or failed setup leaves
  plugin selection unchanged.
- Run reports initially open the first step and its evidence. Conversation
  Activity shows Studio authoring actions with automation identity and relevant
  revision, step, and tool details.
- Automation start and terminal notifications link to saved run reports.
  Internal agent sessions do not generate duplicate conversation-reply alerts.
- Model settings label reasoning support as **Supports reasoning controls**.
  Disabling these controls leaves the provider's reasoning defaults in effect.

### Fixed

- Automation authoring preserves connected payloads and agent assignments,
  validates complete draft batches and their receipts before saving, and prevents
  partial writes or stale draft updates. Drafts whose complete authoring receipt
  exceeds capacity save no changes.
- Automation runs retain specific failure causes, resource-limit explanations,
  blocked outcomes, and uncertain tool effects. Reports distinguish an attempted
  tool invocation from confirmed execution, including cancellation and timeout;
  late tool evidence is retained without rewriting a settled uncertain outcome.
- Automation agent steps use isolated sessions with their selected tools and
  result schema. Temporary transcripts and attachments are cleaned up after
  execution; restart reconciles abandoned sessions and source preparations while
  preserving run evidence. Interrupted runs are not automatically replayed.
- Republishing an automation without changing its timing preserves timer
  deadlines and interval or folder-polling cadence. New or changed one-shot
  schedules in the past are rejected before publication.
- Run now and Run again show **Starting** and prevent duplicate starts while the
  request and navigation complete. Delayed responses after changing environments
  or views cannot replace the current selection.
- Folder intake retains bounded deduplication history and reports capacity
  exhaustion instead of forgetting old file versions and processing them again.
- Studio authoring catalogs distinguish permissions for future workflow runs
  from the current conversation's authority. They identify whether the catalog
  is for a new automation or a specified automation's permission scope. Draft
  authoring does not grant execution permissions.
- File operations reject foreign or ambiguous path namespaces, including after
  dot-segment normalization, before preparing or writing a target. Execution
  Agent and Supervisor workflows receive the request-bound filesystem root when
  selecting directories and file paths.
- EXEC retains complete stdout and stderr on disk with bounded pipe buffers.
  Declared text is admitted through runtime context budgets separately from
  delivery metadata. Tool catalogs describe the 8,192-character command limit
  and file payload semantics.
- EXEC retains unaccepted output and process receipts across approval waits
  within its configured retention period. Periodic cleanup expires abandoned
  output while protecting active readers and writers. Concurrent waits and
  cancellations claim terminal delivery once; rejected presentation leaves
  output available for a later observation. Storage and expired-output failures
  retain the process identity and do not replay the command.
- Tool payload authoring preserves the selected operation objective during direct
  Execution Agent execution, including batches. Structured JSON payloads reject
  duplicate member names before tool execution.
- Supervisor workflows preserve canonical tool and delegated-role evidence
  through compaction and saved approvals. Invalid checkpoints are isolated
  without discarding healthy evidence.
- Context admission can compact conversation history and then active-request
  context when the first reduction is insufficient, including with smaller model
  windows. The final input must satisfy existing context limits before retained
  reductions are committed, while preserving cancellation and steering behavior.
- Execution Agent selects the canonical tool results needed to complete an
  operation's remaining parameters, including batched invocations. Unselected
  earlier results stay out of Controls input, and compaction remains bound to
  the selected assignment.
- Semantic compaction rebalances earlier summaries as evidence arrives while
  preserving source identities. Its instructions prioritize unfinished
  comparisons, exact record/value associations, and explicit omitted details.
- Complete semantic checkpoints use a shared token allowance of 30% of each
  consuming model's context window, including summaries, continuation, and
  reference metadata. Provider token counts are used when available; otherwise
  the configured estimator applies. Full input still reserves response headroom
  and must fit its hard context limit.
- Execution Agent Controls, payload authors, and Auditor reviews reuse verified
  source summaries within the same request, call, and accepted objective.
  Unmatched evidence
  and independent supplements remain available; changed objectives or steering
  cannot reuse stale summaries.
- Operation-supervision notices retain their accepted action and result through
  compaction, using exact evidence or a verified summary marked as partial.
- Compacted inputs can proceed above the compaction trigger only when they fit
  the hard input budget and every eligible history and active-request source
  has a complete exhaustion proof. New reductions must also reduce input;
  discarded history cannot supply an exhaustion proof.
- Compacted tool receipts replace duplicate summaries only when they exactly
  cover the output. Summaries that differ from the output, including in
  whitespace, remain unchanged.
- Compaction output validation and provider token counting obey the model
  attempt's deadline and cancellation while asynchronous validation is pending.
- Context indicators consistently use a measured input count or a labeled
  estimate. Measurements and compaction remain tied to the correct model
  invocation across step changes, initial request events, and session replay.
- After request admission, Supervisor failures persist one bounded explanation
  while retaining the original failure cause. Cancellation, newer steering, and
  terminal delivery failures cannot create a second terminal response.
- Execution Agent and Worker guidance uses saved scripts for long programs,
  requires complete commands, and distinguishes failed parsing from zero matches
  or completed analysis. Advisory plans include script creation before execution.
- OpenAI core decisions leave room for reasoning when it is enabled or left to
  provider defaults. The short decision-output cap applies only when reasoning
  is explicitly disabled. Output-limit failures explain exhaustion and suggest
  reviewing the model and reasoning settings.
- Document-reading tools explain supported formats and direct source-code reads
  to the available file readers, including unsupported-format errors.
- Brave search retains retrieved results when an optional source-page fetch times
  out and reports incomplete coverage. Cancellation and overall deadlines still
  stop the search.
- Project inspection, code outlines, JSON inspection, local search, and disk
  probes resolve relative paths against the current request's working directory.
  Project trees, manifests, and reusable search-result paths retain that same
  directory across concurrent project requests.
- Supervisor-based SPARK initiatives author the message, title, and handoff
  background in separate raw-text stages. Source selection, objectives, and
  timing remain structured, and accepted stage progress is preserved. Raw
  authoring avoids conflicting calibration instructions and reports its text
  contract in diagnostics.
- Proactive SPARK progress remains valid for up to six days from admission
  across restarts and shared daily quota deferrals. At exhausted quota,
  completion requires successful replay of all required stages without a new
  model call. Changed or incomplete progress waits for available quota.
- Proactive suggestions are recorded once, in order, as assistant messages in
  SPARK history and follow normal context compaction. Recent human messages can
  guide the language and tone of suggestions, without changing initiative
  eligibility, learned facts, or permissions.
- Clearing SPARK messages coordinates with active requests, saved approvals, and
  proactive delivery. Transcript attachment cleanup can resume after a failure
  or restart. Environment navigation preserves drafts and queued messages until
  navigation checks have passed.
- SPARK notifications are retained and open the correct environment and
  conversation, targeting the exact retained message when available. Companion
  accepts these links for replies, suggestions, approvals, and failures, and
  rejects malformed targets.
- SPARK keeps unread state across reconnects and marks only visible messages
  as read.
- Projects, Spark, and the model catalog refresh when onboarding makes the
  Runtime ready. Older responses and setup errors cannot overwrite refreshed
  state. SPARK guides users to model settings when configuration is missing and
  disables unavailable actions.
- macOS screen capture preserves numeric geometry across native observations,
  avoiding false desktop-change failures before capture.
- Mac notification setup preserves the compiler-generated app executable and
  verifies the installed bundle before advertising notification support.
- Mac key combinations accept case-insensitive key names and the Cmd alias;
  the tool contract documents supported modifier and navigation names.

### Upgrade notes

- The scheduler journal upgrades automatically to schema version 4 while
  preserving existing Jobs and run history. ABot 1.5.0 cannot read the upgraded
  journal; back up scheduler data before upgrading if a downgrade may be needed.
- Update the installed Companion to release 10 through **Home → Computer access**
  for Studio and SPARK notification links and the Mac capture, notification,
  keyboard, and permission fixes. On macOS, check the Companion and active
  Runtime permissions separately; a grant for one route does not grant the other.
- Previously delivered SPARK suggestions remain in their historical
  conversations. Suggestions without a saved handoff brief cannot open a new
  work conversation. Clearing SPARK messages preserves the conversation's
  identity, permissions, and long-term memory.
- EXEC's former `outputMaxChars` setting no longer clips output.
  `outputRetentionMs` defaults to seven days after capture writers close;
  reading or restoring saved output does not renew this period. Retention limits
  output age and does not impose a disk-space quota.
- Older SPARK progress can reuse compatible review stages; changed JSON authoring
  stages are regenerated under the current quota. Learning and reassessment
  keep their existing 24-hour progress lifetime.
- Automation step details are retained for 30 days and reports for 90 days.
  Source snapshots remain while referenced by retained reports; unresolved
  effects delay cleanup. Reruns require their retained source snapshots.
  Ordinary Job history keeps its existing retention behavior.

### Development

- CI runs tests in parallel shards and verifies complete, non-duplicated test
  coverage before passing validation. The separate macOS Companion checks were
  expanded, and asynchronous tests wait for completion signals.
- Regression coverage includes history and active-request reduction,
  context-window changes, canonical handoffs, generated report evidence,
  subsequent recall, and unrelated follow-up requests.

## 1.5.0 - 2026-09-28

ABot 1.5.0 introduces ABot Spark, desktop observation and control, native
notifications, and a redesigned Web UI. It also expands memory management and
strengthens request cancellation, approvals, and delegated-work reliability.

### Added

- ABot Spark brings optional learning from computer activity and proactive
  conversation suggestions. Collection, learning, and proactive mode have
  independent controls and activity hours. Learning and proactive reviews select
  models and share daily usage limits; application rules separately control
  collection and processing. Collection and proactive messages are off by default.
- Desktop activity collection uses visible accessibility text from the paired
  computer, with bounded local history, application filtering, and explicit
  partial-coverage reporting. Learning and proactive reviews cannot invoke tools
  or act on suggestions themselves.
- Spark learning can start on a time interval or an eligible observation count.
  Supervisor profiles use bounded review stages with saved progress that can
  resume after pauses, resource deferrals, or restarts while its inputs remain
  valid. Execution Agent profiles use direct reviews.
- A dedicated Memory workspace manages saved records and embedding setup;
  Spark shows memory candidates. Home offers a keep-or-delete review of saved
  memories, resumes unfinished reviews, and hides completed reviews until more
  records are available.
- SYSTEM desktop tools discover desktops and windows, capture visible screens
  or regions, and click, move, drag, scroll, type text, press key chords, or focus
  an observed window. Actions bind to a fresh observation and reject detected
  focus, session, or geometry changes.
- Desktop backends cover Windows, macOS, and Linux X11/Wayland, with host access
  from WSL or Docker through supported native routes or the paired Companion.
  Available operations depend on the desktop, installed helpers, and OS grants;
  see the [SYSTEM platform requirements](plugins/system/README.md).
- Tool images travel as temporary request-bound media to supported model
  consumers. Screenshots are excluded from persisted conversation history and
  ordinary provider traces, and released when the request ends or is cancelled.
  Models without image support receive an explicit limitation.
- A persistent Notifications inbox provides unread filtering, read controls,
  and source links for replies received outside the focused conversation,
  failures, pending approvals, and Spark suggestions.
- Native desktop alerts use the paired Companion on Windows, macOS, and Linux,
  with settings for each notification kind and visible delivery status.
  Delivery can work with the browser closed while Runtime and Companion run;
  operating-system notification permissions and platform requirements apply.
- Conversation organization adds a pinned section, drag-and-drop and keyboard
  reordering, and archive/restore controls. These preferences are local to the
  browser and environment; archived conversations are also hidden from Home.
- Direct workspace URLs and browser Back/Forward restore the selected
  environment, conversation, configuration section, or Job.
- A persistent composer Stop control cancels the active request, closes owned
  resources, and preserves the stopped exchange for later conversation context.
  Completed tool effects are not rolled back.
- Spark's initial proactive conversation offers **Keep** and **Not interested**
  before the user replies. Keep records a browser-local choice; Not interested
  archives the conversation and returns Home.
- Project groups initially show five conversations with **Show more / Show less**.
  Search reveals every match, and pinned and ordinary conversations remain uncapped.
- Web UI approval waits are saved with their conversation and survive Runtime
  restart. An explicit decision resumes the exact prepared action when its saved
  continuation is compatible. New messages and Jobs in that conversation wait
  until the request resumes or is cancelled.
- The optional `@abot-ai/runtime/plugin-sdk/computer-access` entry point lets
  compatible plugins reuse Runtime-owned computer backends and the paired
  Companion connection.

### Changed

- The Web UI uses an ink-and-mint design with labeled navigation, clearer
  configuration forms, collapsible project groups, and a Home composer anchored
  below the dashboard.
- Agent activity appears inline in conversations, with an optional timeline and
  compact, expandable reasoning. Home brings unread suggestions, pending
  approvals, recent conversations, and Companion updates into view.
- Computer access uses one setup and pairing shared by SYSTEM, Spark, and
  compatible plugins. Linux setup is available, and Windows/WSL setup no longer
  requires changing interop settings or restarting the distribution.
- Automatic memory proposals from conversations and Spark share one candidate
  pool and admission policy. A new candidate requires at least two independent
  evidence opportunities and a configurable promotion score before recall.
  Replayed observations and unchanged revisits do not count as new support.
- Explicit requests to remember a fact can use protected core-memory saves
  bound to the current user message. Manual records, edits, and deletions take
  precedence over automatic replacements. The standalone memory plugin retains
  its separate store and does not require the core memory service.
- Jobs support saved Full or FULL+ permissions. New Jobs default to Full, and
  existing Jobs retain their permission mode unless explicitly changed.
- Newly added model profiles use separate configuration files. Removing a model
  declaration preserves its file and credentials; existing inline profiles
  remain supported.
- Worker and Planner handoffs retain full result prose without fixed character
  ceilings, subject to configured context admission and compaction.
- Home and Jobs refresh from committed server events while preserving current
  selection, expanded sections, focus, and scroll position.

### Fixed

- Fresh Web UI onboarding keeps unavailable pages disabled and hides Spark until
  setup is ready, while independent Computer access remains available. Spark
  Settings also exposes the existing save action beside Activity permissions.
- Spark activity authorization is separate from its start/stop controls. Home starts
  the authorized activities together; stopping preserves the saved selection,
  and granting permission requires a configured model without starting work.
- Computer access stays at the top of Home with connection status and pairing
  controls. Models and Plugins have their own navigation pages, and Config is
  renamed System while preserving existing links and unsaved-change protection.
- Native macOS Computer access connects or repairs through the installed ABot
  runtime, preserves pairing, and uses a stable private Node executable across
  sign-ins. Companion startup handles macOS temporary-directory and broker
  socket path limits.
- Companion loopback connections support IPv4 and IPv6 while preserving the
  Runtime hostname for TLS certificate validation.
- On macOS, Home and Spark offer **Restart collection** after an Accessibility
  permission block. The action rechecks access without restarting the Runtime,
  changing collection settings, interrupting reviews, or deleting pending work.
  Permission guidance identifies the Companion executable and checks for consent
  for up to two minutes before offering another attempt.
- System status and trace paths follow the selected environment and ignore stale
  responses after switching. Notifications use readable cards, Schedules opens
  with the Active filter, and plugin states have distinct color indicators.
- Invalid, truncated, or timed-out delegated model output returns a failure to
  the correct parent without granting completion or review approval. Recognized
  root-output failures can return confirmed progress and remaining limitations,
  while cancellation, request deadlines, and newer steering retain priority.
- Exact audit evidence uses the model's physical context budget instead of
  failing solely because it crosses the ordinary compaction trigger.
- Saved Web approvals retain their remaining execution budgets and release live
  request resources while waiting. Compatible waits can resume after restart or
  Computer reconnection without repeating model decisions or payload preparation.
  Bridge and scheduler clients retain their existing live-owner approval lifecycle;
  elapsed time or connection loss does not become a user rejection.
- Waiting, resumed, and final output remain in one conversation response with a
  continuous activity timeline. Saved approval prompts are excluded from later
  model history, preserving the preceding final answer and settled artifact paths.
- Duplicate or stale approval decisions cannot dispatch a different activation.
  Cancellation remains distinct from rejection, and unavailable or incompatible
  continuations remain visible and cancellable.
- Tool outcomes and unavailable source content use neutral presentation with
  expandable error details. Spark activity markers reflect Collection, Learning,
  and Proactive state and stop active animation when connection state is stale.
- Stopping a request preserves already streamed response text and accepted
  steering in durable conversation history. Cancellation and graceful shutdown
  handle late model results and concurrent request lifecycle transitions.
- Memory admission, explicit supersession, and policy changes apply atomically.
  Saved records remain protected from stale replacement candidates, duplicate
  evidence, and concurrent manual changes.
- Spark preserves eligible pending work across transient failures, processing
  pauses, budget exhaustion, and restart. Completed review stages and committed
  receipts prevent repeating accepted work; expired or changed inputs invalidate
  saved progress.
- Spark collection reduces repeated reads on noisy screens, avoids duplicate
  embeddings, and excludes ABot's own identifiable windows. Collection and
  processing exclusions remain independent, with visible coverage limitations.
- Companion observations redact entire fields containing recognized credential
  labels or secret formats before transport, including captured text and source
  metadata. Recognition is bounded and applies only to new observations.
- Notification history reconciles atomically, avoids duplicate records, and
  retains delivery failures. Unconfirmed alerts are not resent after reconnect
  or restart. Windows setup repairs notification registration and removes owned
  legacy registrations.
- Companion updates replace the running bundle while preserving pairing.
  Source Web UI startup builds the Companion before starting the service.
- Model configuration writes preserve referenced paths and pinned snapshots,
  reject unsafe file entries, coordinate removal with pending saves, and avoid
  duplicate profiles when activation is deferred.
- Web UI navigation rejects stale session loads and replayed activity, preserves
  read-only dashboard access during configuration recovery, and reports memory
  availability and review errors.
- Document-reader windows distinguish omitted leading content from remaining
  trailing content, so reaching the end of a document does not claim that the
  complete document was returned.

### Upgrade notes

- Approval events from older versions cannot become executable saved continuations.
  Restart interrupts work that was running and never automatically replays it;
  compatible saved approval waits remain pending. If an action was already running
  when interrupted, inspect its effects before trying again.
- Update an installed Companion through **Home → Computer access** for the
  current desktop, notification, and observation-redaction features. Updating
  Runtime alone does not replace an already running native Companion.
- Core memory storage upgrades automatically to schema version 5, preserves
  existing records, and creates a private `.pre-v5.backup`. ABot 1.4.0 cannot
  read the upgraded store; preserve the backup if a downgrade may be needed.
  The independent memory plugin's storage is unchanged.
- Desktop control still requires native acceptance checks for the actual OS,
  permissions, applications, and model provider. Automated transport and helper
  tests do not establish interactive support on every desktop; current coverage
  and platform limits are documented in the SYSTEM plugin.

## 1.4.0 - 2026-09-20

ABot 1.4.0 adds guided setup, project conversations, FULL+ system access,
and connections from Docker to applications on the host computer.

### Added

- Guided Web UI setup for OpenAI or Ollama, optional embeddings, and plugin
  selection. Additional models can reuse saved provider connections while
  preserving existing profiles and the default model.
- Configuration controls for installed plugins and individual tools, with
  saved selections applied to idle Runtime environments.
- Conversation file previews and downloads from Activity when the filesystem
  provides a stable working-folder identity. Supported documents can also open in their
  default application on a locally connected Mac.
- Projects group conversations above ordinary sessions and use independently
  selected working folders. Creating a project does not change the configured
  default workspace or introduce a permissions sandbox.
- FULL+ mode enables task-relevant application discovery, launching, and system
  commands without additional ABot approval prompts. Ask and Full request
  approval for each prepared system action; Full recommends FULL+ for future
  actions. Operating-system permissions still apply, and disabled tools remain
  unavailable in every mode.
- Guided computer access connects a Docker Runtime to its Windows or macOS host
  through a native companion, with automatic pairing, connection status, and
  disconnection controls. Chat offers setup guidance when required access is
  missing; working native access needs no companion installation.
- A Windows setup script repairs unavailable WSL interop, preserves unrelated
  settings, and automatically restarts only the selected distribution without
  a typed restart confirmation. The setup screen explains the interruption
  before download, and access is verified after the restart.
- Execution Agent planning can report an explicitly adopted plan and item
  progress through the existing Web UI plan display, without extra model
  decision turns for status updates.

### Changed

- New conversations remember the user's last explicit permission-mode selection
  in the browser, including FULL+. Existing conversations retain their own mode.
- Activity and approval cards expose recorded system commands, arguments,
  operating-system target, working directory, and elevation details.
- Connected-computer capabilities are offered only when available. Connection
  identities stay internal, and prepared actions remain bound to their target
  through approval and execution.
- Execution Agent guidance favors planning and independent review for complex
  development, including sequential work on a single integrated application.
  A selected working folder does not authorize overwriting an existing app;
  new-app requests call for a distinct destination or target clarification.

### Fixed

- Long Worker activity descriptions are bounded without aborting otherwise valid
  capability actions, preserving complete Unicode characters.
- System launch guidance clarifies platform-specific argument support and avoids
  treating an unverified application outcome as a reason to repeat the action.
- Delegated Planner reuses the same canonical capability descriptions and
  context-budget admission as Supervisor, including structured-output repairs,
  replacing its separate aggregate-tag catalog without changing tool scopes.
- Supervisor routing receives canonical operation descriptions and available
  execution targets when the complete catalog fits its context, so delegation
  does not rely only on tool names. Compact fallbacks preserve complete coverage
  and explicitly identify omitted detail. Routing retries reselect this optional
  brief so structured-output repairs retain their required input capacity.
- Setup and configuration edits preserve provider selections, credentials, and
  model profiles across retries. Configuration saves coordinate concurrent
  changes and keep recovery available for malformed configuration files.
- Background computer-status checks preserve the configuration view and avoid
  repeated rendering when the displayed state has not changed.
- The Jobs workspace keeps content and feedback within a consistent width.
- Execution Agent audits select their own whole original evidence from a
  complete work inventory and can request another evidence bundle. Prior
  advisory summaries no longer crowd out work evidence, and unchanged
  completed reviews are not repeatedly offered. Exact duplicate proof is sent
  once, and evidence admission uses the configured model context budget rather
  than a fixed character limit. Completion-review guidance avoids routine audits
  after each edit and keeps unperformed functional tests visible as gaps.
  Both passing and gap verdicts require the original evidence the auditor marks
  as needed; replacement bundles must retain all such evidence. Plan adoption
  schemas bind each task ID to its selected Planner proposal.
- EXEC uses declared sensitivity instead of parsing shell commands for permission
  decisions. Execute, wait and cancel ask for exact-action approval in Ask/Full
  and run automatically in FULL+. Approved commands retain their original text
  and can use any existing cwd accessible to the OS user. Approval cards show
  the complete command/cwd or process controls; disabled tools stay unavailable.
- Ambiguous Dev View locators report bounded candidate line ranges and concrete
  numeric controls instead of leaving the caller without observed locations.

## 1.3.1 - 2026-09-07

### Fixed

- Initialization creates the configured working and storage directories for
  each environment and preserves existing configuration and custom paths.
- File creation, editing, directory inspection, local search, and shell
  commands now work on macOS while retaining path containment, atomic writes,
  and process cancellation safeguards.

## 1.3.0 - 2026-09-07

ABot 1.3.0 adds native scheduled Jobs, explicit memory recall, and richer
Web UI feedback.

### Added

- The Web UI opens on a Home dashboard with recent Job activity, recent
  conversations including unread messages, and shortcuts for attachments,
  Jobs, conversations, and configuration. Its shared composer starts a new
  conversation while keeping the existing Chat draft separate. Empty activity
  offers editable Job templates that create dedicated conversations on Save.
- Native one-time and recurring Jobs persist their task, model, and mode, with
  a built-in schedules capability and Web UI management and run history.
  Jobs run while the local runtime host is active; missed offline occurrences
  are recorded without being backfilled.
- Supervisor and Execution Agent can request focused long-term memory recall
  and continue the same root decision when memory is enabled.
- Chat messages render Markdown tables, nested lists, quotes, code, and clickable
  links, with bounded, cached rich link previews.

### Changed

- Local runtime applications share scheduler ownership, with isolated storage
  for named environments and durable scheduling history.
- Tool Activity uses compact evolving rows with executor attribution, expandable
  recorded input/output, and distinct partial, empty, unchanged, and failed
  outcomes.
- Live activity text describes the current phase below assistant content;
  animation respects reduced-motion preferences and stays static during approval
  waits or disconnections.
- The Jobs workspace uses compact rows, defaults to active and paused Jobs,
  opens the first visible editor, and refreshes lists without replacing drafts
  or losing matching selections.
- Web UI typography is slightly smaller while mobile and touch form controls
  retain readable sizing.
- Explicit memory recall has a configurable per-request limit through
  `longTermMemory.maxRecallCallsPerRequest` (default: 5). Reaching the limit
  preserves retrieved context and allows normal request continuation.

### Fixed

- Direct Supervisor responses retain a bounded recommendation from the accepted
  routing decision and discard superseded response preparation after steering.
- Scheduled requests carry their Job and run origin into root decisions and
  response authoring. Scheduling descriptions distinguish reminders from tasks
  the runtime should perform.
- Memory recall continuations preserve the accepted lookup, linked result, and
  ordering relative to completed child calls, including after compaction.
- Activity summaries highlight only the failure count, and rejected tool
  preparations or executions settle their correlated lifecycle.

## 1.2.0 - 2026-09-04

ABot 1.2.0 focuses on stronger delegated-work handoffs, bounded web search,
and clearer execution visibility in the Web UI.

### Added

- Light web search works without a Brave API key, using a bounded catalog of
  public sources and local relevance ranking. Coverage is limited to those
  sources; a configured Brave search does not fall back to Light on failure.
- Supervisor routing receives a budgeted, passive capability overview derived
  from the same available-capability registry used by the capability brief.
- A current-turn Planning drawer in the Web UI shows plan items and progress
  above the composer.
- Compact role activity and role avatars make active delegated work visible
  without expanding the full Activity view.
- Web-source receipts and compact source links in Activity distinguish returned
  content, snippets, references, omitted output, and failed fetches. They describe
  bounded tool output, not proof that the model read or cited a source.
- Conversation history can copy a session's exact filename for support and
  troubleshooting.

### Changed

- Model selection and reasoning-depth controls now sit in the Web UI composer,
  with an updated responsive layout and accessible control labels.
- Conversation history stays docked on wide screens, while Runtime, Logs, and
  Health tools are grouped under Configuration's Operations view.
- Web UI typography and responsive spacing improve conversation readability;
  history rows use compact titles instead of expanded metadata.
- Context usage is presented as a compact indicator in the Web UI composer.
- Planned Work assigns exactly one production plan item per Worker invocation;
  Supervisor owns subsequent review delegation.
- Delegated Planner and Worker results carry runtime-owned provenance receipts
  that preserve their producing call and work lineage across continuations.
- Development tooling is updated, with additional regression coverage for
  blocked Planner handoffs.

### Fixed

- Planner-owned Workers retain their exact assignment, working directory, and
  relevant dependency artifacts across decision, payload, and result authoring.
- Planner-led changes to existing projects keep bounded target discovery within
  the implementation task, preserving canonical project paths and avoiding
  redundant inspection when current target context is already supplied.
- Planner receives the complete available capability-group catalog, including
  descriptions and declared effects, when scoping delegated work.
- Reviewer receives the canonical completion target and exact delegated results;
  structured verdicts preserve reported gaps across role handoffs.
- Reviewer audits require coverage of supplied evidence and multi-target mutation
  verification, and reject pass verdicts that contradict their own findings.
- Ollama structured output no longer receives an artificially low token ceiling
  derived from JSON schema size. Physical-context and core-decision limits remain
  in effect.
- Complete system-probe requests avoid an unnecessary controls-refinement step.
- Gateway request decoding preserves UTF-8 characters split across incoming
  chunks, keeping token measurements bound to the exact request content.
- Web UI tool counters count actual invocations, and context usage from the
  previous request stays hidden while a new request is pending.
- Planning drawer state survives failed-session restoration, steering, and
  overlapping live and replayed progress updates.
- Execution guidance preserves existing resources during creation and calls for
  clarification when a mutation target or scope remains ambiguous after required
  read-only discovery.

## 1.1.0 - 2026-08-30

ABot 1.1.0 focuses on upgrade-safe configuration, optional cross-session
memory, and stronger execution evidence.

### Added

- Optional passive long-term memory across sessions, disabled by default, with
  OpenAI and Ollama embedding support, bounded retrieval and background
  persistence, CLI and Web UI onboarding, and record management.
- Request Runner Config v2 with sparse model-step routing overrides, a shared
  step timeout default, and sparse per-step timeout and instruction settings.

### Changed

- Fresh initialization writes Config v2 while preserving existing local config
  files unless replacement is explicitly requested.
- The Config workspace has been redesigned with visible Supervisor/Worker and
  Execution Agent routes plus safer load, edit, save, and environment
  transitions.
- Capability execution now preserves the selected action and objective through
  payload authoring, execution, and returned evidence, with bounded supervision
  before execution and across repeated operations.
- Public Git and npm artifacts are generated from the same verified snapshot.

### Fixed

- Provider adapters preserve an explicit `reasoningEffort: "none"` end to end;
  OpenAI sends it as `reasoning.effort: "none"` instead of omitting it and
  allowing provider defaults to silently re-enable reasoning.
- Legacy 1.0.0 request-runner configs without `schemaVersion` remain usable
  without migration or automatic file rewrites when new model steps are added.
- Repeated or refined capability selections, pending Worker execution, payload
  objectives, and tool-result evidence remain bound to the exact accepted
  operation, with bounded handling for non-progress loops.
- Exec filesystem mutations are included in the returned tool-result evidence.
- Final responses no longer emit stale deferred acknowledgements.

## 1.0.0

- Initial public runtime library surface.
- Public runtime config schema and sanitized example config.
- Source checkout init flow through `npm run init`.
- Runtime plugin contract and example plugins.
