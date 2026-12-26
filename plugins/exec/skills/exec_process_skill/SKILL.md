# Exec Process Tool Instructions

- Use `wait_for_process` only after `execute_command` reports that the command is still running.
- Copy the latest `process_id` and `cursor` exactly and continue the same process without restarting its command.
- Use `cancel_process` only when the current task no longer needs the active process or the user asks to stop it.
- Process IDs belong to one loaded plugin instance and session; never reuse one across runtimes or sessions.
- Do not cancel a process whose result is still required, and do not retry a stale cursor unchanged.
- These are sensitive actions like command execution: Ask/Full request approval through the runtime; FULL+ proceeds without an extra prompt. Approval never permits a different process or a replay of the original command.
