# Desktop observation and input

Use computer_desktops to discover desktop identity and readiness. Capture, accessibility, input and window readiness are separate, and a command connection does not prove a usable desktop. Existing windows and signed-in sessions are reused.

Observe the chosen desktop before input. Every discovery or observation attempt invalidates earlier references, even if it fails; only a usable result supplies fresh ones. Act only with the latest desktop_ref, observation_ref and window_ref. Input needs an observation under two minutes old and consumes its reference. computer_act returns the next screenshot and references when it can; continue from them without an extra observe. If that capture fails or the observation is missing or stale, observe again.

Coordinates are positions in the latest image, starting at (0,0). For a region, pick a rectangle in the current image, then use the new image's coordinates. The plugin handles scaling, offset and DPI. Occluded or omitted content was not observed.

type_text inserts literal text; press_keys takes an array of key names, not a shell command. Follow each operation's platform notes for keys and scrolling. focus_window may be rejected by the platform.

Dispatch status is not_dispatched, accepted, partial or unknown. Accepted proves input injection, not the application effect; judge the result from the returned image and accessibility data. If post-action capture fails, keep the receipt and observe again; never repeat a possibly completed click or keystroke. Focus, geometry or session drift can invalidate an action.

Images and references are temporary request evidence. If a capability is unavailable, report it; do not switch to another desktop or session.
