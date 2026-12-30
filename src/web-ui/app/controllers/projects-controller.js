import { confirmDialog } from "../components/confirmation-dialog.js";
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function createProjectsController({
  client,
  getEnvironmentId,
  getInitialToolPermissionMode = () => "ask",
  isRuntimeReady = () => true,
  getConversationRevision,
  prepareConversation,
  openSession,
  loadSessions,
  onChange,
  notify,
  onProjectCreated,
  onSessionCreated = () => {},
  confirmAction = (message) => confirmDialog(message, { title: "Delete project", confirmLabel: "Delete project", tone: "danger" }),
}) {
  let revision = 0;
  let currentEnvironment = getEnvironmentId();
  let runtimeReady = isRuntimeReady();
  let browseRevision = 0;
  let listRevision = 0;
  let activationRevision = 0;
  let state = {
    projects: [],
    deletedProjectIds: [],
    loading: false,
    error: "",
    draft: null,
    busyProjectId: "",
  };
  const snapshot = () => state;
  const publish = () => onChange(snapshot());
  function canUseProjects() {
    if (!isRuntimeReady()) return false;
    return client.supportsProjects();
  }

  function isCurrentEnvironment(environmentId, token) {
    if (!canUseProjects()) return false;
    if (environmentId !== getEnvironmentId()) return false;
    return token === revision;
  }
  const hasCurrentDraft = (environmentId, token, draft) =>
    isCurrentEnvironment(environmentId, token) && state.draft === draft;

  function canApplyProjectList(environmentId, token, listToken) {
    if (!isCurrentEnvironment(environmentId, token)) return false;
    return listToken === listRevision;
  }

  function canApplyFolderListing(environmentId, token, draft) {
    if (!canUseProjects()) return false;
    if (state.draft !== draft) return false;
    if (token !== browseRevision) return false;
    if (!draft.pickerOpen) return false;
    return environmentId === getEnvironmentId();
  }

  function canEditProjectDraft(draft) {
    if (!draft) return false;
    return !draft.saving;
  }

  function canCreateProject(draft) {
    if (!canUseProjects()) return false;
    if (!canEditProjectDraft(draft)) return false;
    if (draft.pickerOpen) return false;
    return !draft.loading;
  }

  function canBrowseProjectFolders(draft) {
    if (!canUseProjects()) return false;
    if (!canEditProjectDraft(draft)) return false;
    return draft.pickerOpen;
  }

  function canSelectProjectFolder(draft) {
    if (!canBrowseProjectFolders(draft)) return false;
    if (draft.loading) return false;
    if (draft.error) return false;
    return Boolean(draft.listing?.directory);
  }

  function isProjectDraftField(field) {
    return ["name", "directory"].includes(field);
  }

  async function load() {
    synchronizeProjectRuntime();
    const environmentId = getEnvironmentId();
    const token = revision;
    const listToken = ++listRevision;
    if (!canUseProjects()) {
      state = { ...state, projects: [], deletedProjectIds: [], loading: false, error: "" };
      publish();
      return;
    }
    state = { ...state, loading: true, error: "" };
    publish();
    try {
      const result = await client.listProjects(environmentId);
      if (!canApplyProjectList(environmentId, token, listToken)) return;
      state = { ...state, projects: result.projects ?? [],
        deletedProjectIds: result.deletedProjectIds ?? [], loading: false };
    } catch (error) {
      if (!canApplyProjectList(environmentId, token, listToken)) return;
      state = { ...state, loading: false, error: errorMessage(error) };
    }
    publish();
  }

  function closeCreate() {
    activationRevision += 1;
    browseRevision += 1;
    state = { ...state, draft: null };
    publish();
    return true;
  }

  async function browse(directory = "", cursor = "") {
    const draft = state.draft;
    if (!canBrowseProjectFolders(draft)) return;
    const token = ++browseRevision;
    const environmentId = getEnvironmentId();
    draft.loading = true;
    draft.error = "";
    if (!cursor) draft.listing = null;
    publish();
    try {
      const result = await client.browseProjectFolders(
        directory,
        cursor,
        environmentId,
      );
      if (!canApplyFolderListing(environmentId, token, draft)) return;
      const entries = cursor
        ? [...(draft.listing?.entries ?? []), ...result.entries]
        : result.entries;
      draft.listing = { ...result, entries };
    } catch (error) {
      if (!canApplyFolderListing(environmentId, token, draft)) return;
      draft.error = errorMessage(error);
    }
    draft.loading = false;
    publish();
  }

  function openFolderPicker() {
    if (!canUseProjects()) return Promise.resolve();
    const draft = state.draft;
    if (!canEditProjectDraft(draft)) return Promise.resolve();
    draft.pickerOpen = true;
    return browse(draft.directory);
  }

  function cancelFolderPicker() {
    const draft = state.draft;
    if (!canEditProjectDraft(draft)) return;
    browseRevision += 1;
    draft.pickerOpen = false;
    draft.loading = false;
    draft.listing = null;
    draft.error = "";
    publish();
  }

  function selectFolder() {
    const draft = state.draft;
    if (!canSelectProjectFolder(draft)) return;
    draft.directory = draft.listing.directory;
    cancelFolderPicker();
  }

  function openCreate() {
    if (!canUseProjects()) return;
    activationRevision += 1;
    state = {
      ...state,
      draft: {
        name: "",
        directory: "",
        pickerOpen: false,
        listing: null,
        loading: false,
        saving: false,
        error: "",
      },
    };
    publish();
  }

  function updateDraft(field, value) {
    if (!canEditProjectDraft(state.draft)) return;
    if (!isProjectDraftField(field)) return;
    state.draft[field] = value;
    if (field !== "directory") return;
    cancelFolderPicker();
  }

  async function create() {
    const draft = state.draft;
    if (!canCreateProject(draft)) return;
    const environmentId = getEnvironmentId();
    const token = revision;
    draft.saving = true;
    draft.error = "";
    publish();
    let result;
    try {
      result = await client.createProject(
        { name: draft.name.trim(), directory: draft.directory.trim() },
        environmentId,
      );
    } catch (error) {
      if (!hasCurrentDraft(environmentId, token, draft)) return;
      draft.saving = false;
      draft.error = errorMessage(error);
      publish();
      return;
    }
    if (!hasCurrentDraft(environmentId, token, draft)) return;
    const project = result.project;
    listRevision += 1;
    state.loading = false;
    state.projects = [
      ...state.projects.filter((entry) => entry.id !== project.id),
      project,
    ];
    draft.saving = false;
    closeCreate();
    try {
      if (onProjectCreated) await onProjectCreated(project);
      else await newConversation(project.id);
    } catch (error) {
      if (isCurrentEnvironment(environmentId, token))
        notify(errorMessage(error), "failed");
    }
  }

  async function newConversation(projectId) {
    if (!canUseProjects()) return;
    if (state.busyProjectId) return;
    const environmentId = getEnvironmentId();
    const toolPermissionMode = getInitialToolPermissionMode();
    const token = revision;
    const conversationRevision = getConversationRevision();
    const activationToken = ++activationRevision;
    let prepared = prepareConversation();
    if (typeof prepared?.then === "function") prepared = await prepared;
    if (!prepared) return;
    if (!isCurrentEnvironment(environmentId, token)) return;
    if (activationToken !== activationRevision) return;
    if (getConversationRevision() !== conversationRevision) return;
    state = { ...state, busyProjectId: projectId };
    publish();
    try {
      const result = await client.createProjectSession(
        projectId,
        environmentId,
        toolPermissionMode,
      );
      onSessionCreated(result.sessionId);
      if (!isCurrentEnvironment(environmentId, token)) return;
      await loadSessions();
      if (!isCurrentEnvironment(environmentId, token)) return;
      if (activationToken !== activationRevision) return;
      if (getConversationRevision() !== conversationRevision) return;
      await openSession(result.sessionId);
    } catch (error) {
      if (isCurrentEnvironment(environmentId, token))
        notify(errorMessage(error), "failed");
    } finally {
      if (isCurrentEnvironment(environmentId, token)) {
        state = { ...state, busyProjectId: "" };
        publish();
      }
    }
  }

  function getDeletedProjectIds() {
    if (currentEnvironment !== getEnvironmentId()) return [];
    if (!canUseProjects()) return [];
    return state.deletedProjectIds;
  }

  function canDeleteProject(projectId) {
    if (!projectId) return false;
    if (!canUseProjects()) return false;
    if (state.busyProjectId) return false;
    return !state.deletedProjectIds.includes(projectId);
  }

  async function deleteProject(projectId, projectName = projectId) {
    synchronizeProjectRuntime();
    if (!canDeleteProject(projectId)) return false;
    const environmentId = getEnvironmentId();
    const token = revision;
    const target = JSON.stringify(state.projects.find((project) => project.id === projectId));
    const confirmed = await confirmAction(
      'Delete "' + projectName + '"? Its conversations will move to Conversations. The working folder and its files will not be deleted.',
    );
    if (!confirmed) return false;
    if (!isCurrentEnvironment(environmentId, token)) return false;
    if (!canDeleteProject(projectId)) return false;
    if (JSON.stringify(state.projects.find((project) => project.id === projectId)) !== target) return false;
    listRevision += 1;
    state = { ...state, busyProjectId: projectId, loading: false };
    publish();
    let deleted = false;
    try {
      await client.deleteProject(projectId, environmentId);
      if (!isCurrentEnvironment(environmentId, token)) return false;
      deleted = true;
      listRevision += 1;
      state = { ...state,
        projects: state.projects.filter((project) => project.id !== projectId),
        deletedProjectIds: [...new Set([...state.deletedProjectIds, projectId])],
        loading: false,
      };
      publish();
      await loadSessions();
      return isCurrentEnvironment(environmentId, token);
    } catch (error) {
      if (!isCurrentEnvironment(environmentId, token)) return false;
      notify(errorMessage(error), "failed");
      return deleted;
    } finally {
      if (isCurrentEnvironment(environmentId, token)) {
        state = { ...state, busyProjectId: "" };
        publish();
      }
    }
  }

  function retainedProjectDraft(environmentChanged) {
    if (environmentChanged) return null;
    if (!state.draft) return null;
    return { ...state.draft, loading: false, saving: false, error: "",
      pickerOpen: false, listing: null };
  }

  function hasProjectRuntimeChanged(environmentId, ready) {
    if (currentEnvironment !== environmentId) return true;
    return runtimeReady !== ready;
  }

  function synchronizeProjectRuntime() {
    const environmentId = getEnvironmentId();
    const ready = isRuntimeReady();
    const environmentChanged = currentEnvironment !== environmentId;
    if (!hasProjectRuntimeChanged(environmentId, ready)) return false;
    const draft = retainedProjectDraft(environmentChanged);
    currentEnvironment = environmentId;
    runtimeReady = ready;
    revision += 1;
    listRevision += 1;
    browseRevision += 1;
    activationRevision += 1;
    state = { projects: [], deletedProjectIds: [], loading: false, error: "", draft, busyProjectId: "" };
    publish();
    return true;
  }

  function runtimeAvailabilityChanged() {
    if (!synchronizeProjectRuntime()) return Promise.resolve();
    if (!canUseProjects()) return Promise.resolve();
    return load();
  }

  return {
    snapshot,
    load,
    environmentChanged: runtimeAvailabilityChanged,
    runtimeAvailabilityChanged,
    openCreate,
    closeCreate,
    updateDraft,
    openFolderPicker,
    cancelFolderPicker,
    selectFolder,
    browse,
    create,
    newConversation,
    deleteProject,
    getDeletedProjectIds,
  };
}
