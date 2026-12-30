import { openChatProjectCreation } from "./chat-project-creation.js";
import { renderChatSetup, renderSetupProject } from "./chat-setup-view.js";

function needsAgentSetup(agent) {
  if (!agent || agent.id === "abot" || agent.status !== "active") return false;
  const choices = agent.definition.onboarding;
  if (!choices || choices.setupSkipped || choices.notes?.trim()) return false;
  return choices.role !== "custom";
}

function newDraft(agent) {
  return {
    revision: agent.revision, name: agent.definition.name, icon: agent.definition.icon, role: agent.definition.onboarding.role,
    projectId: agent.definition.projectId ?? null, guidance: "", preferences: "",
    started: false, editing: false, suggested: false, pending: "", error: "",
  };
}

function setupConflict(state) {
  if (!state.guidance.trim()) return "Write instructions or ask me to suggest a draft first.";
  if (state.preferences.trim()) return "Request a revision or clear your feedback before saving.";
  if (!state.projectId) return "";
  if (!state.projects?.some(project => project.id === state.projectId)) return "Check your project selection before saving.";
  return "";
}

// Each conversation window owns one transient setup draft, independent of its chat transcript and composer.
export function createAgentChatSetup({ client, root, scope, isCurrent, onProjectCreated, onSaved }) {
  let state;
  const owns = draft => state === draft && isCurrent(scope);
  const render = () => { root.innerHTML = renderChatSetup(state); };

  function sync(detail) {
    const { agent } = detail;
    if (!isCurrent(scope) || agent?.id !== scope.selected) return;
    if (state && agent.revision < state.revision) return;
    if (detail.setupAvailable === false || !needsAgentSetup(agent) || detail.isDeleting) {
      if (state) { state = undefined; root.hidden = true; root.replaceChildren(); }
      return;
    }
    if (state?.revision !== agent.revision) {
      state = newDraft(agent);
      state.canCreate = client.supportsProjects?.() === true && typeof client.createProject === "function";
      render();
    }
    root.hidden = Boolean(state.finished || detail.status !== "idle");
  }

  function projectView(draft) {
    const area = root.querySelector("[data-setup-project]");
    if (area) area.innerHTML = renderSetupProject(draft);
  }

  async function loadProjects(draft) {
    if (draft.loading) return;
    draft.loading = true;
    draft.projects = undefined;
    draft.projectError = false;
    projectView(draft);
    try {
      const { projects } = await client.listProjects(scope.environment);
      if (!Array.isArray(projects)) throw new Error("Invalid project list");
      draft.projects = projects;
    } catch { draft.projectError = true; }
    finally { draft.loading = false; }
    if (owns(draft)) projectView(draft);
  }

  function change(target) {
    if (!state || root.hidden || state.pending || !isCurrent(scope)) return;
    if (target.name === "projectId") {
      const missing = state.projectId && !state.projects?.some(project => project.id === state.projectId);
      state.projectId = target.value || null;
      if (!missing) return;
      projectView(state);
      root.querySelector('select[name="projectId"]')?.focus();
      return;
    }
    if (target.name === "guidance" || target.name === "preferences") state[target.name] = target.value;
  }

  async function suggest(draft) {
    const request = { expectedAgentRevision: draft.revision, projectSelected: Boolean(draft.projectId) };
    if (draft.preferences.trim()) request.preferences = draft.preferences.trim();
    if (draft.guidance.trim()) request.draft = draft.guidance.trim();
    const { suggestion } = await client.suggestAgentSetup(scope.selected, request, scope.environment);
    if (!owns(draft)) return;
    if (!suggestion?.trim() || suggestion.length > 2000) throw new Error("Invalid suggestion");
    draft.guidance = suggestion;
    draft.preferences = "";
    draft.suggested = true;
  }

  async function finish(draft, action) {
    const request = { action, expectedAgentRevision: draft.revision };
    if (action === "confirm") Object.assign(request, { guidance: draft.guidance.trim(), projectId: draft.projectId });
    await client.finishAgentSetup(scope.selected, request, scope.environment);
    if (!owns(draft)) return;
    draft.finished = true;
    root.hidden = true;
    root.replaceChildren();
    onSaved(scope);
  }

  async function click(target) {
    const action = target.dataset.agentSetup;
    if (!state || root.hidden || !isCurrent(scope) || !root.contains(target)) return;
    const interruptSuggestion = action === "skip" && state.suggesting;
    if (state.pending && !interruptSuggestion) return;
    // Detach a slow model response before skipping. Only the new draft owns the UI.
    if (interruptSuggestion) state = { ...state, loading: false, suggesting: false };
    const draft = state;
    if (action === "new-project" && draft.canCreate && !draft.loading) {
      return openChatProjectCreation({
        client, root, environment: scope.environment, isCurrent: () => owns(draft),
        finish(project) {
          if (project) {
            draft.projects = [...(draft.projects ?? []).filter(p => p.id !== project.id), project];
            draft.projectId = project.id;
            draft.projectError = false;
            draft.error = "";
            void onProjectCreated?.();
          }
          render();
          const selector = project ? 'select[name="projectId"]' : '[data-agent-setup="new-project"]';
          root.querySelector(selector)?.focus();
        },
      });
    }
    if (action === "reload") return loadProjects(draft);
    if (action === "collapse") {
      draft.editing = false;
      draft.error = "";
      render();
      root.querySelector('[data-agent-setup="open"]')?.focus();
      return;
    }
    if (action === "open") {
      draft.started = draft.editing = true;
      render();
      root.querySelector('textarea[name="guidance"]')?.focus();
      return loadProjects(draft);
    }
    if (!["suggest", "skip", "confirm"].includes(action)) return;
    draft.error = action === "confirm" ? setupConflict(draft) : "";
    if (draft.error) { render(); root.scrollTop = root.scrollHeight; return; }
    draft.suggesting = action === "suggest";
    draft.pending = draft.suggesting ? "Preparing instructions…" : "Saving…";
    render();
    try {
      if (action === "suggest") await suggest(draft);
      else await finish(draft, action);
    } catch {
      draft.error = action === "suggest" ? "I couldn’t prepare a draft. You can write one or try again."
        : "Couldn’t confirm this change. Check the agent’s current settings.";
    }
    if (!owns(draft) || draft.finished) return;
    draft.pending = "";
    draft.suggesting = false;
    if (action === "suggest") draft.started = draft.editing = true;
    render();
    if (draft.error) root.scrollTop = root.scrollHeight;
    else root.scrollTop = 0;
    if (action === "suggest" && !draft.projects) await loadProjects(draft);
  }
  return { sync, click, change };
}
