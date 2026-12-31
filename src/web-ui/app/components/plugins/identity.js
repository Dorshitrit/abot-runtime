import * as icons from "./icons.js";

const bundled = new Map([
  ["exec", {
    title: "Exec",
    icon: icons.terminal,
    description: "Run shell commands and follow long-running processes.",
    tools: new Map([
      ["exec", { title: "Run command", description: "Run a shell command and return its output." }],
      ["exec_wait", { title: "Check progress", description: "Read new output from a running command." }],
      ["exec_cancel", { title: "Stop command", description: "Cancel a process started by Exec." }],
    ]),
  }],
  ["gmail", {
    title: "Gmail",
    icon: icons.gmail,
    description: "Find and read conversations in your connected inbox. Manage your Google account from Home.",
    tools: new Map([
      ["gmail_search", { title: "Search Gmail", description: "Find conversations that match a query." }],
      ["gmail_read_thread", { title: "Read conversation", description: "Open the messages in a specific thread." }],
    ]),
  }],
  ["google-calendar", {
    title: "Google Calendar",
    icon: icons.calendar,
    description: "Read events and find available times. Manage your Google account from Home.",
    tools: new Map([
      ["calendar_list_calendars", { title: "List calendars", description: "See the calendars available to the connected account." }],
      ["calendar_list_events", { title: "List events", description: "See events in chronological order." }],
      ["calendar_get_event", { title: "Read event", description: "View the details of one event." }],
      ["calendar_search_events", { title: "Search events", description: "Find matching events across calendars." }],
      ["calendar_suggest_time", { title: "Suggest a time", description: "Find openings for the requested attendees." }],
    ]),
  }],
  ["local-search", {
    title: "Local search",
    icon: icons.folderSearch,
    description: "Find files in your agent’s work folder and configured workspace sources.",
    tools: new Map([
      ["local_search", { title: "Search files", description: "Match file names, folders or text without editing files." }],
    ]),
  }],
  ["memory", {
    title: "Memory",
    icon: icons.book,
    description: "Let your agent work with saved long-term memories.",
    tools: new Map([
      ["memory_get", { title: "Read memories", description: "Read a page of stored entries." }],
      ["memory_search", { title: "Search memories", description: "Find stored entries that match a query." }],
      ["memory_add", { title: "Save a memory", description: "Remember information when you ask." }],
      ["memory_delete", { title: "Delete a memory", description: "Remove a specific saved entry." }],
    ]),
  }],
  ["system", {
    title: "System",
    icon: icons.monitor,
    description: "Work with applications, commands and desktops on connected computers.",
    tools: new Map([
      ["system_targets", { title: "List systems", description: "Find operating systems available for a request." }],
      ["system_command", { title: "Run system command", description: "Run a command on the selected system." }],
      ["system_applications", { title: "Find applications", description: "Look up registered applications." }],
      ["system_launch", { title: "Launch application", description: "Open a registered application." }],
      ["computer_desktops", { title: "List desktops", description: "Check available desktops and permissions." }],
      ["computer_observe", { title: "Observe desktop", description: "Inspect the screen and accessibility information." }],
      ["computer_act", { title: "Control desktop", description: "Perform a mouse, keyboard or focus action." }],
    ]),
  }],
  ["web", {
    title: "Web",
    icon: icons.globe,
    description: "Search the web, open pages and read the parts you need.",
    tools: new Map([
      ["web_search", { title: "Search the web", description: "Find public sources and preview matching results." }],
      ["web_fetch", { title: "Fetch pages", description: "Get a short excerpt from up to three URLs." }],
      ["web_open", { title: "Open a page", description: "Open a result or URL for a closer look." }],
      ["web_find", { title: "Find on page", description: "Locate matching text in an open page." }],
      ["web_read", { title: "Read a section", description: "Read selected lines or list links on the page." }],
    ]),
  }],
]);

// The catalog only sets this flag for direct, allowlisted Runtime manifests.
function bundledIdentity(plugin) {
  if (plugin.onboardingAvailable !== true) return undefined;
  return bundled.get(plugin.id);
}

const acronyms = new Set(["api", "json", "rss", "sql", "url"]);

function readablePluginId(id) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/u.test(id)) return id;
  return id.split("-").map((word) => {
    if (acronyms.has(word)) return word.toUpperCase();
    return word[0].toUpperCase() + word.slice(1);
  }).join(" ");
}

export function renderPluginIcon(plugin) {
  return bundledIdentity(plugin)?.icon ?? icons.generic;
}

export function pluginTitle(plugin) {
  return bundledIdentity(plugin)?.title ?? readablePluginId(plugin.id);
}

export function pluginDescription(plugin) {
  return bundledIdentity(plugin)?.description || plugin.description || "Installed Runtime plugin.";
}

export function toolTitle(plugin, capability) {
  return bundledIdentity(plugin)?.tools.get(capability.id)?.title ?? capability.id;
}

export function toolDescription(plugin, capability) {
  const tool = bundledIdentity(plugin)?.tools.get(capability.id);
  return tool?.description || capability.description || "No description provided.";
}
