# Exec Tool Instructions

- ALWAYS start at the request root (`cwd="."` or omit `cwd`) unless the target directory is confirmed to exist. A change of directory lasts one call.
- To access `dir/file`, omit `cwd` and use `dir/file`, or set `cwd` to `dir` and use `file`. With `cwd=dir`, repeating `dir/file` points to `dir/dir/file`.
- NEVER set `cwd` to a directory being created by this command or another command in the same batch. Create it from an existing parent. Use it within that command after creation, or wait for confirmation before using it as `cwd` in a later call.
- Use simple non-interactive commands in the specified shell. Time, output and process limits apply. Check exit status and relevant output or files. Keep stderr for debugging.
- Use `wait_for_process` to follow a running process without restarting it.
- All exec tools are sensitive. Ask and Full require approval for each exact action. FULL+ skips the prompt. OS permissions still apply.

## With command isolation

In the sandbox, NEVER use `/dev/fd` or Bash process substitution (`<(...)` or `>(...)`). Use a pipe (`|`) to pass output to another command. If a command needs a file path, create and use a temporary file in `/tmp` within the same call.

Share files in the project or agent work folder. Set `cwd` only for an existing subfolder.
Supported files and empty directories sync back even on a nonzero exit. Check `appliedFiles`, `workspace.directoriesChanged` and exclusions. With `workspace.temporary`, files stay in the session and `changeSetId` identifies a download.

## Without command isolation

- Relative `cwd` starts in the agent work folder. Use `workspace/...` for the configured workspace or an absolute host directory.
- Commands run as the Runtime host user. Paired computers are separate. The plugin does not inspect commands for sensitivity or restrict paths. FULL+ grants no extra OS privileges.
- If the OS blocks shell setup, report it without retrying or bypassing the restriction.
