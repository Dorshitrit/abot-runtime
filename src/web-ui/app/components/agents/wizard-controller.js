import { emptyAgentDraft, agentDraftFromDetail, agentDraftAuthoring, restoreAgentDraft, unchangedLongManualPrompt, validateAgentDraft, AGENT_FOCUS } from "./onboarding-options.js";
import { renderAgentProjectSelector } from "./project-selector.js";

export function createAgentWizard({ client, drafts, view, getScope, getModels, getRevision, onSaved }) {
  let state = null, epoch = 0;
  let catalogRevisions = new Map();
  const scopeMatches = (pending) => pending === state && pending.environment === getScope().environment;
  const draftKey = (id) => id ? `${id}:onboarding` : "$new";
  const render = () => view.wizard(state && { ...state, models: getModels() });
  function persist(pending) {
    const draft = { ...pending.draft };
    if (draft.projectId === (pending.initial?.projectId ?? "")) delete draft.projectId;
    if (draft.notes === pending.initial?.notes) delete draft.notes;
    if (pending.editing) draft.agentRevision = pending.agentRevision;
    return drafts.write(pending.environment, draftKey(pending.id), { onboarding: JSON.stringify(draft) });
  }

  async function loadProjects(pending) {
    try {
      const { projects } = await client.listProjects(pending.environment);
      if (!Array.isArray(projects)) throw new Error("projects_unavailable");
      pending.projects = projects;
    } catch { pending.projectError = true; }
    if (scopeMatches(pending) && pending.step === 3) showProjects(pending);
  }
  function showProjects(pending) {
    // A late project list must not replace a field the user is already editing.
    const mount = view.query("[data-agent-wizard-project]");
    if (mount) mount.innerHTML = renderAgentProjectSelector({
      projectId: pending.draft.projectId, projects: pending.projects, error: pending.projectError, disabled: pending.busy,
    });
    else render();
  }

  async function refreshPreview(pending, updateView = true) {
    const request = ++epoch;
    const { draft } = pending;
    try {
      const manual = unchangedLongManualPrompt(pending.initial, draft, pending.definition);
      const authoring = agentDraftAuthoring(draft, pending.initial);
      if (manual) authoring.onboarding.custom = "";
      const { preview } = await client.previewAgentAuthoring({ authoring, ...(pending.id ? { targetAgentId: pending.id } : {}) }, pending.environment);
      if (!scopeMatches(pending) || request !== epoch) return false;
      pending.previewText = manual ?? preview.basePrompt;
      if (updateView) render();
      else { const previewNode = view.query("[data-agent-prompt-preview]"); if (previewNode) previewNode.textContent = pending.previewText; }
      return true;
    } catch (error) {
      if (scopeMatches(pending) && request === epoch) { pending.error = error.message; pending.previewText = ""; render(); }
      return false;
    }
  }
  function open(detail) {
    const scope = getScope(), id = detail?.agent.id || "";
    const saved = drafts.read(scope.environment, draftKey(id)).onboarding;
    const initial = detail ? agentDraftFromDetail(detail) : null;
    let draft = initial ? structuredClone(initial) : emptyAgentDraft();
    const agentRevision = detail?.agent.revision;
    try {
      if (saved) {
        const prior = JSON.parse(saved);
        // Setup may have been confirmed in chat while this form was closed.
        if (initial && prior.agentRevision !== agentRevision) {
          delete prior.projectId;
          if (detail.agent.definition.onboarding?.workGuidance) delete prior.notes;
        }
        draft = restoreAgentDraft(prior, draft);
      }
    } catch { /* Use the saved agent if a draft is malformed. */ }
    state = { id, environment: scope.environment, editing: Boolean(detail), agentRevision, initial, draft, step: detail ? 3 : 0, error: "", busy: false, definition: detail?.agent.definition };
    render(); view.query("[data-agents-wizard] button")?.focus();
    const projects = loadProjects(state);
    if (state.step === 3) return Promise.all([projects, refreshPreview(state)]);
    return projects;
  }
  async function change(target) {
    if (!state || state.busy) return;
    const pending = state;
    if (target.name === "projectId") {
      if (!pending.projects || (target.value && !pending.projects.some(project => project.id === target.value))) return;
      const unavailable = pending.draft.projectId && !pending.projects.some(project => project.id === pending.draft.projectId);
      pending.draft.projectId = target.value;
      if (unavailable) {
        showProjects(pending);
        view.query("[data-agent-wizard-project] select")?.focus();
      }
    } else if (["name", "custom", "notes"].includes(target.name)) pending.draft[target.name] = target.value;
    else return;
    const preview = pending.step === 3 && target.name !== "projectId" ? refreshPreview(pending, false) : null;
    try { await persist(pending); } catch (error) { if (scopeMatches(pending)) { pending.error = error.message; render(); } }
    await preview;
  }
  async function choose(group, value) {
    if (!state || state.busy) return;
    const pending = state, draft = pending.draft;
    if (!Object.hasOwn(draft, group)) return;
    if (["outputs", "asks"].includes(group)) {
      if (draft[group].includes(value)) draft[group] = draft[group].filter(id => id !== value);
      else if (group !== "outputs" || draft.outputs.length < 2) draft[group].push(value);
    } else draft[group] = value;
    if (group === "role" && !draft.name) draft.name = AGENT_FOCUS[value]?.name || "";
    pending.error = "";
    if (pending.step === 3 && !await refreshPreview(pending)) return;
    try { await persist(pending); } catch (error) { if (scopeMatches(pending)) pending.error = error.message; }
    if (scopeMatches(pending)) render();
  }
  async function submit() {
    if (!state || state.busy) return;
    const pending = state;
    if (pending.step < 3) {
      pending.error = validateAgentDraft(pending.draft, pending.step, getModels());
      if (!pending.error) pending.step++;
      render();
      if (pending.step === 3) await refreshPreview(pending);
      return;
    }
    pending.busy = true; render();
    try {
      if (!await refreshPreview(pending)) { pending.busy = false; if (scopeMatches(pending)) render(); return; }
      pending.error = validateAgentDraft(pending.draft, pending.step, getModels());
      if (pending.error) { pending.busy = false; render(); return; }
      await persist(pending);
      if (!scopeMatches(pending)) return;
      const authoring = agentDraftAuthoring(pending.draft, pending.initial);
      if (Object.hasOwn(authoring, "projectId") && !pending.projects)
        throw new Error("Reopen settings to load projects before changing workspaces.");
      if (authoring.projectId && !pending.projects.some(project => project.id === authoring.projectId))
        throw new Error("Choose an available project or remove the workspace selection.");
      const manual = unchangedLongManualPrompt(pending.initial, pending.draft, pending.definition);
      if (catalogRevisions.get(pending.id) > pending.agentRevision)
        throw new Error("This agent changed. Reopen settings to review the latest configuration.");
      const expectedRevision = getRevision();
      const input = manual ? { expectedRevision, definition: {
        name: authoring.name.trim(), icon: pending.id === "abot" || pending.initial.color === pending.draft.color ? pending.definition.icon : authoring.icon,
        basePrompt: manual, modelProfileId: authoring.modelProfileId, toolPermissionMode: authoring.toolPermissionMode,
        ...(Object.hasOwn(authoring, "projectId") ? { projectId: authoring.projectId } : {}),
      } } : { authoring, expectedRevision };
      const result = pending.editing ? await client.updateAgent(pending.id, input, pending.environment) : await client.createAgent(input, pending.environment);
      const savedId = result.agent?.id || result.targetAgentId || result.id || pending.id;
      const closing = scopeMatches(pending);
      if (closing) { state = null; render(); }
      try { await drafts.write(pending.environment, draftKey(pending.id), {}); }
      catch { if (closing) view.error?.("Agent saved. The previous form draft could not be cleared.", false); }
      if (closing && !state && getScope().environment === pending.environment) await onSaved(savedId);
    } catch (error) {
      if (!scopeMatches(pending)) return;
      pending.busy = false;
      const code = error.code || error.message;
      pending.error = error.message;
      if (code === "agents_agent_busy")
        pending.error = "Finish or stop this agent’s open task before saving changes. Your edits are saved as a draft.";
      if (code === "agents_project_unavailable")
        pending.error = "That project is no longer available. Choose another project or use separate files per session.";
      render();
    }
  }
  return {
    open, change, choose, submit, active: () => Boolean(state), busy: () => Boolean(state?.busy), editingId: () => state?.id || "",
    observeCatalog(agents) {
      // The catalog's revision may advance before the open chat receives its new details.
      catalogRevisions = new Map(agents.map(agent => [agent.id, agent.revision]));
    },
    close() { if (state?.busy) return false; state = null; render(); return true; },
    reset() { state = null; catalogRevisions.clear(); render(); },
    back() { if (state && !state.busy) { state.step = Math.max(0, state.step - 1); state.error = ""; render(); } },
  };
}
