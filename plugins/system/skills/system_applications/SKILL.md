# Applications

system_applications searches the target's declared catalog sources, not every installed executable; catalogComplete covers only those sources. Respect query limits; no match does not prove absence.

Launch with the catalog id, not an executable path. executableResolution only reports whether a path was resolved from system metadata; use that path only when resolved on the same target. Missing metadata is unknown; output_budget_exceeded means detail was withheld, so narrow the query if you need it. Never guess a path from unresolved or ambiguous results.

For native resolution or a specific evidenced location, use bounded system_command inspection, and inspect an ambiguous wrapper, script or link. Avoid full-disk searches and repeated audits without a concrete missing fact.

On macOS, pass a complete HTTP or HTTPS URL as the only argument to system_launch to open it in the selected app. Encode spaces in the URL. Other argument lists are passed as raw startup arguments. On Windows/Linux, pass arguments through the application's own command interface via system_command.

A launch receipt proves dispatch only, not a window or the requested effect. A running application's command line does not list its open documents or tabs, so absence there does not prove a URL failed. Do not relaunch only because verification is unavailable.
