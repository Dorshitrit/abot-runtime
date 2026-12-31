# Agent Database

The Tables workspace uses one personal database per configured Runtime environment.
The module contains no model, session, memory, plugin or browser imports. An open
table in a browser does not create a model request. A project folder and a chat
have independent lifetimes from the database.

## Boundaries

- `index.ts` composes the local file store with the application service. The host
  supplies the resolved runtime directory, the configured environment ID and an
  exclusive file lock. The browser cannot choose a path or an author.
- `createAgentDatabase` is the user management interface. Only this interface
  can change agent access or permanently delete data. `createAgentTableAccess`
  binds the agent to one enabled revision. Each agent read, replay and write
  checks the revision while holding the same lock as access changes. Disabling
  access revokes existing bindings even if the user enables it again later.
- `service.ts` owns the transaction and replay rules. `tables.ts`, `rows.ts` and
  `trash.ts` implement transitions on a transaction-private snapshot. An exception
  discards the entire change, including earlier rows in a batch.
- `queries.ts` projects active data. `decimal.ts` performs exact base-ten
  comparison and summation. Number cells cross the API as decimal strings.
  Dates are calendar days. Missing cells read as null. Omitted keys in an edit
  keep existing values. An explicit null clears one cell.
- `file-store.ts` owns disk access. `snapshot.ts` checks the stored format before
  another write. A replacement store must provide isolated reads and an exclusive
  transaction whose error path leaves the old value untouched.
- `src/web-ui/local-runtime/table-routes.ts` handles same-origin JSON requests.
  The browser client, controller and components own transport, drafts and
  rendering separately. Future consumers should use the same service.

## Execution Agent

**Tables → Agent access** opts the current environment in for ordinary Execution
Agent chats, including project chats. Manual editing works in either state.
The Home switch controls the same setting. After access is enabled there,
the row stays visible for five seconds so you can switch it off again.
Open Tables takes you to the workspace without changing access. The enabled
agent can read and manage this environment's data without per-action approval
in Ask, Full and Full+. Names, Agent Notes and requested results can reach
the selected model, including a cloud model. Turning access off blocks subsequent operations.
It cannot withdraw content already included in a conversation or sent to a model.

The request adapter in `src/runtime/capabilities/agent-tables/` advertises Tables
without automatically listing table names. Tool search offers `read_tables` and
`manage_tables` with operation-specific argument help. While those operations
are available, EA receives guidance to respect the chosen source and ask
before writing if several sources fit or none match. The agent can discover
names through the `catalog` operation of `read_tables`. Creation needs no prior
lookup. There is no content
deduplication or embedding dependency. Scheduled work, background
agents and Spark have no table operations.

For an append, EA can search for `manage_tables` with an exact name as
`target`. The adapter checks it internally against up to 50 active names.
For a match, the next decision receives `insertSchema` with column names, types and
choices only. A complete, current schema allows one insert-only operation.
If it cannot fit, read the table first. This shortcut never survives a checkpoint.
Edits and deletions still require a read.

Agent reads default to 10 rows per page. Larger requests return at most 10 rows.
If more rows match, pass `nextOffset` as `offset` to continue. Catalog and Trash pages contain
up to eight entries. Responses indicate continuation offsets for long values
and additional pages. Updates use request-local row references and require a
complete read of the edited cells at their observed revision. A checkpoint
retains bounded identities, revisions and offsets separately from the normal
execution evidence. An approval resume verifies the request, environment and
access revision before restoring references.

## Supervisor and Worker

Enable **Tables → Agent access** for the environment and set **Tables access → On**
on the primary Supervisor model profile in Models (`execution.tables` set to
`enabled`). Access defaults to off for Supervisor profiles. The environment
grant and the profile setting must both be active. Once enabled, reads and
changes do not require per-action approval. Results may reach cloud models.

When space allows, the Supervisor's initial decision receives a short explanation
of what it can search. Active tables can hold personal lists and records,
including journal entries saved there. If there are no active tables, the
explanation says so. It also states whether the separate Agent Notes journal
has content. By default, neither the Supervisor nor its Workers can read or edit Agent Notes.
This guidance contains no table names, rows or note text. If it is omitted,
the Supervisor cannot infer that the tables or notes are empty.

In **Tables → Agent Notes**, the owner can separately share preferences and
the summary with a specific Supervisor profile. This grant is read-only and
uses the exact profile ID. Both Tables permissions above still apply. Details
and the list of grants are never shared. The grant follows the profile ID,
so revoke it before reusing an ID for another model. The summary and reply
defaults are offered only for the selected Supervisor's final answer, subject
to the same space check as the Execution Agent. Workers receive no Agent Notes
operations or text. Models working on an authorized request use its common
clock, including the chosen time zone for relative dates and scheduling.

When active tables and a Worker read are available, initial routing can also
remind the Supervisor that memory and saved records are separate sources.
The reminder appears just before the current request or after the complete
memory result on return. It respects the user's choice of source and leaves
delegation to the Supervisor. The grant is checked again on each routing pass.
The reminder can be omitted to preserve space for existing context.

The Supervisor can assign the standalone `tables` group to a Worker.
A legacy Planner can also assign it when resuming an older approval.
It provides `read_tables` and `manage_tables` for saved lists and records, including
Trash and restore. File read and write groups do not include these tools.
The Worker receives table names and rows through tool results. It can create
a table directly. To append, read the table first or use one created in this
request. Updates and deletes require current references. Resuming requires
the original profile and an uninterrupted environment grant.

## Agent Notes

The pinned system table has one fixed row. Its Summary (`notes`, up to 800
Unicode code points) holds essentials for future conversations. Details
(`details`, up to 8,000) holds additional information for explicit lookup.
Optional personal preferences and Supervisor sharing choices live on this
same record. All fields share the environment's snapshot, lock, revision and
change receipts. Existing records need no migration. Missing details read
as empty and missing sharing choices grant no Supervisor access.
A regular table named Agent Notes stays separate.

Users can edit the record even with agent access disabled. Each save sends
only changed fields with the observed revision. An empty string clears a
text field. The system table has no structural operations or Trash entries.

Only the user can replace `preferences` or `sharedWith`. Omitting a field preserves
it, including when an Execution Agent updates free text. Preferences are an
object with optional `firstName` (up to 55 Unicode code points), `preferredLanguage`
(two-letter language code), `timeZone` (IANA zone) and `responseStyle` (`concise`,
`detailed`, `step_by_step` or `technical`). Send `{}` to clear preferences. Send an
empty array to revoke all profile grants. Home reads only the name, preferred
language and time zone, even when agent access is off. It never receives the
summary, details or grants. With access off, the onboarding preferences write
requires the observed disabled access revision under the storage lock.
New schedules can use the preferred zone. Explicit schedule zones take
priority and existing jobs retain their own settings.

When access is on, ordinary Execution Agent decisions and responses receive
the current summary, preferences and a flag indicating whether details exist. No detail text
enters the automatic reference. The model input budget includes the entire
summary, the other messages and the output and safety reserves. The summary
is omitted in full if it would leave fewer than 2,048 input tokens for the next
decision. A compacted input is checked again. The automatic reference stays
outside the conversation history and compaction sources.

When a decision receives the summary, the agent can choose `update_notes`
directly to keep useful facts, preferences and ongoing work current across
chats. The `notes` field replaces the complete summary at its observed revision.
The action uses the existing table write path and preserves the details.
If the summary does not fit, its action and guidance are omitted together.
The response contract and passive memory proposals are independent of this edit.

Use the `note_details` operation of `read_tables` to read details on demand.
Start with `{}` and pass each returned `nextOffset` as `offset` until absent.
Pages fit the regular tool result budget. Offsets count Unicode code points.
The `notes` operation of `manage_tables` updates one or both fields, using the
revision of the delivered summary. Replacing existing details requires a
complete sequential read at that revision in the same request. An edit in
another chat or the browser makes the previous read stale.

Operation arguments and results remain evidence during that request. The note
operations opt out of reusable tool history. Disabling access removes automatic
references and tool offers on subsequent decisions. Prior conversation text
and already delivered model inputs remain unchanged.

## Request lifecycle

The local endpoints use POST with an explicit `environment` query parameter.
The request body limit is 4 MiB.

| Path under `/web-api/runtime/tables/` | Kinds |
| --- | --- |
| `query` | `catalog`, `rows`, `trash`, `notes`, `preferences`, `personalization-options` |
| `change` | `create`, `schema`, `rows`, `deleteTable`, `restore`, `purge`, `notes` |
| `access` | Read with `{}` or update with `{enabled, expectedRevision}`. Both return `{enabled, revision}`. |

A create can include initial rows keyed by the new column names. Subsequent row
writes use immutable column IDs. A schema replacement includes all retained
columns with their IDs. Omitted columns move to Trash. Table edits and deletion
check the table revision. Row batches check the schema revision plus each
affected row's revision, allowing independent edits to different rows.

Each data change carries a fresh `requestId`. A retry of an uncertain submission sends
the same ID and body. The receipt and the data change are saved in one snapshot.
The receipt retains an ID, a digest of the request and a compact outcome without
cell values. A reused ID with different content or author fails. The agent
adapter can supply the digest of its original operation to resolve a retry
after a name has changed. Replaying a receipt never recreates a deleted item.
The service stamps the affected tables and rows with `updatedBy` set to
`user` or `agent`. Distinct rows can share the same values.

Queries sort and filter before paging. The default page size is 50, with a
maximum of 200 rows. Totals cover all matching rows. Use a grouping column to
separate amounts in different currencies. The catalog previews up to five cell
matches per table and reports the total number of matching cells.

## Storage and retention

The file lives under `<runtimeDir>/agent-database/`. Its name is derived from
the environment ID so environments sharing a directory stay separate. Local
file permissions protect the snapshot, which contains ordinary JSON in plaintext.
It is outside the project and sandbox. The host's filesystem backups and access
controls apply.

Agent access defaults to disabled at revision zero. A small, separate
`*.access.json` file holds the setting for each environment. While disabled,
discovery reads only that file. When enabled, each request caches the
names, summary, preferences, revision and details-presence flag until the database file changes. Invalid settings
block agent access and preserve user data.

This implementation is for personal datasets. It reads the whole snapshot and
rewrites it on commit through a synced temporary file and same-directory rename.
The size limit is 64 MiB per environment including receipts and Trash. The last
256 KiB are reserved for deletions and cleanup, which also need a receipt. A table
supports 128 active columns. One change supports up to 1,000 rows. The store
rejects oversized writes without replacing the previous file.

A deletion hides the item immediately. A restore is bound to one deletion time.
The 30-day recovery period is checked on access. Expired items are removed on
the next successful access, with a second check inside the write lock. Purging
removes the selected content immediately from the active storage file. Backups
and external copies are independent.
