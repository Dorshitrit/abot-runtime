import { configurationCategoryForWorkspace, legacyConfigurationWorkspace } from "./configuration-pages.js";

const WORKSPACE_PATHS = Object.freeze({
  home: "/home",
  notifications: "/notifications",
  chat: "/chat",
  schedules: "/schedules",
  automations: "/automations",
  spaces: "/spaces",
  learning: "/learning",
  memory: "/memory",
  skills: "/skills",
  tables: "/tables",
  resources: "/resources",
  models: "/models",
  plugins: "/plugins",
  config: "/system",
});

function routeParameter(parameters, name) {
  const value = parameters.get(name) || "";
  return value.length <= 512 ? value : "";
}

function routeEnvironment(workspace, parameters) {
  if (workspace === "spaces") return "";
  if (workspace === "home" && parameters.has("agent") && parameters.getAll("environment").length > 1) return "";
  return routeParameter(parameters, "environment");
}

// Stored notifications and bookmarks still point to /agents. Only explicit
// Home/agent addresses can select a window in the dashboard.
function homeAgentId(path, parameters, environment) {
  if (path !== WORKSPACE_PATHS.home && path !== "/agents") return "";
  if (parameters.get("spark") === "1") return "";
  if (parameters.getAll("agent").length !== 1) return "";
  if (parameters.has("environment") && !environment) return "";
  return routeParameter(parameters, "agent");
}

export function readWorkspaceRoute(location) {
  const path = location.pathname.replace(/\/$/, "") || "/";
  const requestedWorkspace = Object.keys(WORKSPACE_PATHS).find(
    (name) => WORKSPACE_PATHS[name] === path,
  );
  const parameters = new URLSearchParams(location.search);
  const requestedCategory = routeParameter(parameters, "category");
  const workspace = path === "/config"
    ? legacyConfigurationWorkspace(requestedCategory)
    : requestedWorkspace || "home";
  const automationRun = workspace === "chat" ? routeParameter(parameters, "automationRun") : "";
  const environment = routeEnvironment(workspace, parameters);
  const agent = homeAgentId(path, parameters, environment);
  return {
    workspace,
    environment,
    session: automationRun || agent ? "" : routeParameter(parameters, "session"),
    automationRun,
    ...(agent ? { agent } : {}),
    category: configurationCategoryForWorkspace(workspace) || "",
    tab: routeParameter(parameters, "tab"),
    job: routeParameter(parameters, "job"),
    automation: routeParameter(parameters, "automation"),
    run: routeParameter(parameters, "run"),
    ...(workspace === "plugins" && parameters.has("pluginSource") ? { pluginSource: routeParameter(parameters, "pluginSource"), pluginRef: routeParameter(parameters, "pluginRef"), pluginPath: routeParameter(parameters, "pluginPath") } : {}),
  };
}

function canonicalWorkspace(route) {
  if (route.workspace === "agents") return "home";
  if (route.workspace === "config" && route.category)
    return legacyConfigurationWorkspace(route.category);
  return route.workspace;
}

export function workspaceRouteUrl(route) {
  const workspace = canonicalWorkspace(route);
  const path = WORKSPACE_PATHS[workspace] || WORKSPACE_PATHS.home;
  const parameters = new URLSearchParams();
  if (workspace !== "spaces" && route.environment) parameters.set("environment", route.environment);
  if (workspace === "chat" && route.automationRun)
    parameters.set("automationRun", route.automationRun);
  else if (workspace === "chat" && route.session)
    parameters.set("session", route.session);
  if (workspace === "home" && route.agent) parameters.set("agent", route.agent);
  if (workspace === "plugins") {
    if (route.tab === "discover") parameters.set("tab", "discover");
  }
  if (workspace === "config") {
    if (route.tab) parameters.set("tab", route.tab);
  }
  if (workspace === "schedules" && route.job)
    parameters.set("job", route.job);
  if (workspace === "automations" && route.automation)
    parameters.set("automation", route.automation);
  if (workspace === "automations" && route.run)
    parameters.set("run", route.run);
  const query = parameters.toString();
  return query ? `${path}?${query}` : path;
}

export function configuredRouteEnvironment(environmentId, options) {
  return options.some((option) => option.value === environmentId);
}
