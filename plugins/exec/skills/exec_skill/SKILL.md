# Exec Tool Instructions

- Use `exec` for shell work, including when the user explicitly asks to use the terminal. Prefer dedicated capabilities when the user leaves the method open and they express the work directly.
- Prefer simple commands. Preserve stderr when diagnosing failures; do not hide it merely to simplify output.
- With command isolation off, `exec` uses non-interactive `/bin/bash` on Linux/macOS (including WSL) and Windows PowerShell on native Windows. Use the syntax of that shell. It executes on the Runtime host; it does not target a paired computer.
- With command isolation on, use Linux Bash. Set `cwd` relative to the selected project or agent work folder on every call. `cwd: "."` means the root. A previous `cd` does not persist. For work in an existing `workingDirectory`, set `cwd` to that directory and use paths relative to it without repeating its prefix.
- Supported files and empty directories sync back even on a nonzero exit. Check `appliedFiles` and exclusions. With `workspace.temporary`, files stay in the session and `changeSetId` identifies a download. `$HOME` is temporary.
- With command isolation off, supply an explicit existing `cwd`. Relative paths start from the configured agent-work directory, `workspace/...` selects the configured workspace, and absolute host directories are accepted.
- To create a project, select an existing parent `cwd` and create its directory in the command. With isolation off, selecting a project sets the working context.
- Use file tools to check a particular path or its contents when the task requires that evidence.
- The whole exec family is sensitive: Ask and Full request approval of each exact action through the normal tool flow; FULL+ executes without an additional ABot prompt. Submit the needed operation instead of declaring it unavailable solely because of the selected mode.
- With command isolation off, commands run as the runtime OS user. The plugin does not parse command contents to infer sensitivity or restrict referenced paths. OS permissions still apply; FULL+ does not grant root or Administrator rights.
- Execution has no interactive terminal and retains time, output and process limits. Use non-interactive forms; a terminal prompt cannot be answered through this tool.
- For multi-line input, use the selected shell's syntax: a Bash here-document or a PowerShell here-string. Windows script execution policy remains in force; do not bypass it.
- If a process remains active, continue that exact process with `exec_wait`; do not launch the command again.
- Native Windows commands and their ordinary child processes share a Job Object. Cancelling, timing out, or exiting the shell ends that group; detached background services are not a persistent execution mode. If Windows blocks helper setup, no command runs: report the restriction to the user without retrying or bypassing it.
