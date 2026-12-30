# Projects and FULL+

Projects organize conversations around a working folder. FULL+ authorizes
system actions without per-action approval through the existing permission selector. These are independent choices:
a project does not grant system access, and FULL+ does not require a project.

## Projects

Use the folder-plus button on the navigation rail. Choose a folder in the main
conversation area, optionally give the project a name, and select **Create project**.
**Browse** opens an inline folder picker. Navigate to a folder and choose
**Use this folder** to apply it; cancelling the picker preserves the typed path.
The folder browser shows directories on the Runtime computer, which may differ
from the computer running the browser. Absolute folder paths can also be entered.
On WSL, Windows folders must be accessible through the Linux filesystem, such as
a mounted drive. On a native Mac, choose an accessible macOS directory.

Project groups remain above ordinary conversations in the sidebar. Their plus
button opens another conversation in that project. The existing plus button still
creates an ordinary conversation using the configured default working directory.
There is no fixed product limit on the number of projects. Opening or cancelling
the creation form preserves the current conversation and sends no model request.

The Runtime persists projects and each project's conversation binding. A
conversation's selected directory is resolved for its own requests, including
file output previews. Concurrent projects do not modify one another's directory
or the global configuration. Existing conversations are not migrated automatically.
Project deletion, renaming, and moving existing conversations are outside this
initial feature.

### Restoring a project file

Inside a project, shell commands do not create per-file restore points.
A compatible file plugin can request a private backup before it overwrites
a project file. Each successful backup saves a separate version.

Open **Restore points** in the project header in the local Web UI, choose a
saved version and a file, preview the change, and confirm. The restore changes
the working copy and preserves Git staging. Git projects also have restore
points from the start of a turn. Restore points share a per-environment limit
of 32 points and 128 MiB, expire after 30 days, and are removed when the
conversation is deleted. The maximum size of a backed-up file is 1 MiB.

### Restoring a file outside a project

Before a sandboxed EXEC or SYSTEM command syncs changes to the configured
work folder, ABot saves one private restore point for the files it will
delete or replace. Moving a file over another saves both originals. New
files and unchanged files use no backup space.

Open **Restore points** in the original local Chat conversation or in the
Agent's work session. Select the originals, preview the changes and confirm.
Restoring a moved file recreates the original at its old path. A newly
created destination remains in place. Recovery restores file contents. It
does not undo permission changes or restore deleted metadata. If a path
is now ignored, remove the matching ignore rule before restoring it.

Work folder history is separate from project history. Each environment
keeps up to 32 points and 128 MiB across sessions. Older points make room
automatically. Points expire after seven days or when the session is
deleted. ABot cleans up expired copies on startup and while running.

This covers supported sandbox file syncs only. Unsandboxed commands and
temporary workspaces have no such protection. If an original has changed
during the command or ABot cannot back up the whole batch, sync stops
before writing. The limit is 1 MiB per original or replacement and 16 MiB
of originals per command.

## Permission modes

- **Ask** requests approval before each sensitive action, including EXEC and SYSTEM, using the existing tool-approval flow.
- **Full** keeps ordinary tool behavior and also requests approval before each sensitive action. The approval card recommends FULL+ for future actions without those prompts.
- **FULL+** authorizes task-relevant system actions without additional ABot action
  confirmations or another enablement switch. This includes application discovery
  and launching, general commands, service and process management, installation,
  configuration changes, and other operations the target OS supports.

The selector remembers the user's last explicit choice in this browser. New
conversations, including project conversations, start with that saved choice.
Existing conversations retain their own mode; opening one does not change the
last-choice preference. Legacy conversations without a saved mode remain Full,
and missing or unknown preferences never become FULL+. Each submitted or queued
request captures its own mode; a later selection does not change it.
A client connected to a server without advertised FULL+ support rejects the
unsupported request instead of silently downgrading it.

System capabilities are bundled and enabled by default, using the normal
tool/adapter execution path and the same plugin selection rules as other tools.
A disabled plugin or capability is absent from every request mode, including
FULL+: permission never restores an unavailable tool. Existing explicit
allow/deny selections are respected. Plugin changes use the existing Runtime
restart requirement; FULL+ needs no additional enablement step under the default
selection.
Enabled sensitive capabilities, including every EXEC and SYSTEM operation, are available in all three modes. Their declared
`approval="always"` policy uses the existing runtime approval boundary: Ask and
Full wait for approval of the exact prepared action; FULL+ executes without
that prompt. The card shows recorded target, command, working directory and
elevation details. Approving once neither changes the selected mode nor approves
later actions. Rejection, cancellation or an unavailable approval controller
prevents dispatch. A model instruction, project file or tool result cannot select
the request's mode. Direct tool implementations and low-level registry APIs are
trusted host integration APIs; client requests use the normal invocation boundary.

## Trusted shell execution

The EXEC plugin declares sensitivity through the same `approval="always"`
operation policy as SYSTEM. This covers execute, wait and cancel, without a
tool-name branch in core orchestration. An approval applies to that exact action;
it does not authorize later commands, polling or cancellation actions.

With command isolation off, EXEC passes the approved command to the native shell. It
does not scan its text for paths, shell grammar, program operands or sensitive
effects, and it does not block command names. Omitting `cwd` starts the command
at the request's agent-work root (`.`). An explicit working directory must
exist and be accessible to the OS user. Relative and workspace aliases keep
their existing bases, and absolute host directories are accepted. Project and
file-tool boundaries do not sandbox shell code. Existing file-tool path contracts
remain unchanged. Execution retains non-interactive I/O, process ownership,
cancellation, timeout, output and resource limits.

With command isolation enabled, local commands run in Linux Bash on a fresh,
filtered copy of the selected project or, for a general conversation, the
configured `agentWorkDir`. If that work folder is unavailable or ineligible,
the session uses a temporary workspace with downloadable files.

After each command returns its changes, ABot syncs supported text files
and empty directories back to that folder. The next command can start in
a directory just created. A rename writes the destination before removing
the source. A new destination may have different permissions and metadata.

Sandbox commands using the same source folder wait for one another across
sessions, including conversations using that folder as the default work
directory. Each command takes its copy after the previous one finishes syncing.
Different source folders can run concurrently within the host's capacity.
Temporary workspaces queue separately per session. Waiting counts toward
the command timeout, and a waiting command can be cancelled.

If a command removes a file and the sandbox cannot export all its outputs,
ABot withholds the entire automatic sync to protect the original. For example,
compressing a file and deleting it in one command leaves the original intact
when the archive cannot be exported. A verified rename with an exported
destination can still sync. Excluded inputs alone do not block deletion.
The sandbox compares metadata for dependencies installed by npm before and
after the command. If it cannot confirm that the tree stayed unchanged
within the workspace scan limits, it treats the tree as an excluded output.

Edits made outside this queue can still be overwritten. There is no automatic merge,
review queue or rollback. A nonzero exit can still leave changes. If a
command times out or is cancelled before it returns its changes, there is
nothing to sync. An error during sync may leave earlier changes in place.
`appliedFiles` counts confirmed file operations and excludes directories.

## Operating-system targets

Native Linux and macOS command execution, application discovery and launch use
the target OS adapters. Windows execution from WSL requires working Windows
interop and an actual Windows process; the Runtime reports an unavailable target
when that transport is missing. It does not pretend that a Linux command ran on
Windows. No product names receive special hardcoded handling.

Target discovery distinguishes the Runtime OS from its host: a Linux Runtime
inside WSL does not make a Windows desktop application a Linux application.
Application discovery reports the sources it searched. A complete scan of those
sources does not prove that an application is absent from the computer. When the
catalog is insufficient, use the available target-native inspection commands to
check installation and executable identity before choosing a launch method.

FULL+ does not manufacture Administrator/root rights or bypass OS authorization.
Required OS prompts, credentials and unavailable permissions are reported through
the action result. A command receipt identifies its observed shell or helper;
an application launch receipt records dispatch. Neither proves that the intended
application started or that a visible window appeared. Verify the requested
outcome with target-native evidence before reporting it as achieved. A matching
filename, an exit code, or an already-running process alone does not prove a new
launch. Command output may contain further evidence, but the adapter does not
independently validate the effects of arbitrary commands.

A project folder is the working context, not a ceiling on approved system operations.
System commands can address resources outside it without changing `workspaceDir`
to `/`. Existing file-tool path contracts remain in effect. This feature does not
claim OS sandboxing, folder locking, or protection against another process running
with the same user's OS authority. Approval controls whether a sensitive
action may start; it does not lower that process's OS permissions.

## Connecting a Docker Runtime to its computer

A Docker Runtime can use applications and commands on its Windows, macOS or Linux host
through the optional native host companion. The companion runs as the signed-in
desktop user and connects outbound to the Runtime's published loopback Web UI
address. It does not require a Docker socket, a privileged container, a Windows
drive mount, or WSL interop inside the container. The container remains a separate
Linux target; discovery identifies Docker separately from WSL.

1. Publish the Docker Web UI port on `127.0.0.1` only, and keep the Runtime's data
   directory persistent. In that deployment, set
   `ABOT_WEB_TRUST_LOOPBACK_PUBLISH=1` in the container environment alongside the
   loopback port mapping (for example, `-p 127.0.0.1:5184:5184
   -e ABOT_WEB_TRUST_LOOPBACK_PUBLISH=1`). Open the Web UI using its configured
   hostname and port.
2. In the initial **Computer** step or **Home → Computer access**, choose
   the computer running Docker. On a Mac, choose **Connect a Mac**, install the
   same ABot version's CLI locally, run the displayed command in Terminal and
   enter its separate one-time code. That code is valid for five minutes.
3. On Windows or Linux, download and run the setup script. Windows setup installs
   a private, checksum-verified Node runtime; Linux uses an existing Node runtime.
   The script installs the exact companion build supplied by ABot and pairs
   automatically using a single-use grant valid for 15 minutes.
4. The companion saves a private credential and starts now and at future user
   logins. The Web UI polls actual connection readiness. Downloading the script
   alone is not a successful connection; wait for **Ready**.

The publish-trust setting is off by default. Container detection cannot prove
which host interfaces Docker publishes; a `Host: localhost` request is not proof
of local access. Enable this setting only when every published Web UI port is
restricted to host loopback. Do not enable it for LAN/public port mappings or an
untrusted proxy. It permits the local browser and companion to use the published
port when Docker changes the address/port seen inside the container; it does not
add authentication or secure a remotely exposed Web UI. Native and WSL listeners
retain their existing authority checks.

The companion accepts only Runtime addresses resolving to this computer's
loopback interface. Use the Web UI origin displayed in the connection panel,
including its published port. This connection does not expose a remote command
listener on the native host and does not support pairing to a different computer
over the LAN or internet. Downloadable installers currently require a local HTTP
Web UI origin. They do not disable TLS validation for unsupported HTTPS setups.

One computer connection is shared by all Runtime environments belonging to the
same ABot installation. The native user can pair with one installation at a time;
disconnect before connecting another. Native commands and functioning WSL interop
remain available without the companion. Computer access setup installs the shared
companion for desktop tools and ABot Spark on every supported host, including WSL;
it does not change interop settings or restart WSL. ABot Spark links to this same
setup screen. Enabling or disabling collection does not pair or unpair a computer.

Host requests use the existing system plugin and the same exact-action approval
flow: Ask and Full request approval; FULL+ does not add a separate ABot prompt.
Connecting a computer never enables a disabled plugin or tool. Requests identify
available operating systems, not connection identifiers. Before each request's
model calls, the system plugin captures native targets and the connected computer;
existing native execution takes precedence, and the companion supplies an OS
missing locally. Disconnected computer targets are absent from both the direct
and delegated model catalogs. The plugin binds the destination internally before
exact-action approval. Changing the pairing or reconnecting while approval is
pending invalidates that action; it is never redirected or replayed on a new
connection. Command working directories use the selected OS's path syntax.
A container project path is not automatically translated to a Windows or Mac
path. OS authorization still applies, and a launch receipt alone is not proof
that a visible application window appeared.

When confirmed Docker or WSL readiness requires setup, Chat shows a small,
dismissible suggestion linking to **Home → Computer access**. It does not
appear for working native access, unknown status, or an already paired computer.
It reuses the existing readiness state and refreshes on returning to Chat, without
adding a polling loop. Dismissal lasts until the page is reloaded.

Use **Unpair computer** in the Web UI to revoke the Runtime's pairing and
pending invitations. The connected companion removes its credential after
revocation. Downloaded setup files contain an expiring invitation, so keep them
private and delete them after use. Browser storage retains neither the invitation
nor the persistent credential.

Advanced installations using the ABot CLI can still use `abot host status`,
`abot host disconnect` and `abot host uninstall`. The downloaded installer does
not add a global `abot` command. On Windows, its private Node binary and immutable
companion bundle live under `%LOCALAPPDATA%\ABot\HostCompanion`. On Mac, the Node
executable is `~/.abot/host-companion/runtime/node` and the bundle lives under
`~/Library/Application Support/ABot/HostCompanion`. The same CLI operations can
be invoked as `<node> <companion-bundle> host uninstall`. This removes
the local credential and login registration; use the Web UI to clear Runtime-side
pairing as well. Reconnecting never silently replaces another installation's
saved native connection.

An offline computer is reported as unavailable. The companion reconnects while
the saved pairing remains valid; it never automatically replays an interrupted
system action. Cancellation or revocation attempts to stop an in-flight command,
but effects already performed are not rolled back. If a connection is lost during
execution, inspect the actual host state before trying the action again.

## Platform validation

Native Windows/macOS companion installation, login startup and visible-application
behavior require checks on the target systems; Linux protocol and package
tests do not establish those results.
