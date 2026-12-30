# EXEC

Only `command` is required to start a process. Omitting `cwd` is equivalent to `cwd: "."` for approval and execution. Older plugin versions require the explicit `"."`. Each command starts fresh. To create a directory, start in its existing parent. An unavailable explicit directory prevents the command from starting.

In SUPER and EA, `execute_command` accepts optional `stdin` for programs that read standard input. EXEC sends the exact UTF-8 text once and closes the stream. It preserves whitespace and line endings, adds no newline and never substitutes the text into the command. The limit is 24,576 UTF-16 code units. Empty text sends immediate EOF. Omitted or null input keeps the default behavior. There is no interactive input after launch.

For example, this Bash command appends one line to a file. The command chooses whether to append or replace the file.

```json
{"command":"cat >> news.txt","stdin":"Today's news\n"}
```

Input can appear in approvals and activity history. Keep secrets out of both fields.

Each plugin instance admits up to four active commands per session, including commands still starting. Further starts wait in arrival order for a free slot. The wait counts against the hard timeout and, when applicable, the configured yield interval. If the wait expires, `exec_process_limit_reached` means the command never started. A running command keeps its slot until it settles. Waiting and cancelling an existing process use no additional slot.

In Full+ the original command waits for its terminal result, including output and confirmed changes. There is no intermediate model turn to poll or cancel it. Request cancellation, hard timeout and idle timeout remain active. Ask, Full and callers without host-captured Full+ authority retain the configured yield interval and explicit process controls. A Worker with the write group can use `wait_for_process` if permitted. Each wait still follows the normal approval policy.

Commands on the same sandbox workspace are serialized. A yielded handle with `processStatus: "queued"` is waiting for dispatch. It uses the same continuation ID, cursor and `exec_process_running` code as a running process. Waiting counts against the hard timeout. On hosts that signal dispatch the idle timer starts only when the queue hands off to the sandbox process. Older hosts retain their previous timing.

With command isolation off, EXEC runs trusted, non-interactive commands on the Runtime host. Linux/macOS and WSL use `/bin/bash -lc`; native Windows uses the system Windows PowerShell with no profile or visible console window. Companion routing belongs to SYSTEM.

The existing `exec`, `exec_wait`, and `exec_cancel` operations retain their exact-action approvals, request/session ownership, output cursors, retained output and time limits. Relative directories use the request's agent-work root; `workspace/...` uses the workspace, and absolute directories keep their explicit meaning. Commands run with the Runtime user's permissions; the directory is not a sandbox.

With command isolation enabled, EXEC runs Linux Bash on a filtered copy of the selected project or the configured `agentWorkDir`. The caller can choose a directory within that workspace. A missing or unverified sandbox blocks execution. `appliedFiles` counts file operations synced to the source folder. When the host confirms directory creation or removal, `workspace.directoriesChanged` is true. This lets a silent command report a change even for an empty directory. Older hosts omit the field. Changes can overwrite concurrent edits and persist after a nonzero exit. If a general conversation needs a temporary workspace, `workspace.temporary` is true and `changeSetId` identifies a downloadable snapshot.

## Windows process lifetime with isolation off

Before executing the supplied command, a PowerShell bootstrap compiles an internal C# adapter and attaches the shell to an unnamed Windows Job Object. The shell holds the sole, non-inheritable handle with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; ordinary child processes inherit job membership. Cancellation, time limits and shell exit terminate the group. The adapter does not support escaping background services or elevate privileges.

The bootstrap reads its command envelope over the input pipe. When standard input is supplied it reads only the envelope's byte count and leaves the following UTF-8 bytes for the command. Multiline text and the full command limit remain independent of Windows command-line length. Output is UTF-8 and uses the existing retained-output path. Native program exit codes are preserved. PowerShell script execution policies are never changed or bypassed.

If language policy, compilation or job setup blocks startup, the command never runs and the returned diagnostic tells the model not to retry or bypass the restriction. The user or administrator must restore helper availability. The adapter requires no separate installation.

No live process is persisted or replayed during request restoration. The existing terminal-output snapshot remains the only saved execution state. A Job Object is process-local and ends with its owning shell.

Output metadata is written to a synced temporary file and atomically renamed on every platform. Unix also syncs the parent directory; Node does not support that directory sync on Windows, so directory-entry durability across sudden power loss is not guaranteed there. Write, file-sync and rename errors remain failures.

Filesystem change summaries on Windows use non-following file metadata (size and modification time). They do not read file contents for hashing, because Node has no Windows `O_NOFOLLOW`; a same-size edit that preserves the modification time can be unobserved. Command output and exit status are still reported. Linux/macOS retain bounded content hashing.
