import { escapeHtml as html, escapeAttribute as attr } from "../../lib/text-format.js";

/** Only the registered ID belongs in a draft. Folder names are display data. */
export function renderAgentProjectSelector({ projectId, projects, error, disabled, canCreate = false, name = "projectId" }) {
  const available = Array.isArray(projects) && !error;
  const choices = available ? projects : [];
  const unknown = projectId && !choices.some(project => project.id === projectId);
  const labels = new Map();
  for (const project of choices) labels.set(project.name, (labels.get(project.name) ?? 0) + 1);
  const options = choices.map(project => {
    const caption = labels.get(project.name) > 1 ? `${project.name} · ${project.directory}` : project.name;
    return `<option value="${attr(project.id)}"${project.id === projectId ? " selected" : ""} dir="auto">${html(caption)}</option>`;
  });
  let hint = "A project shares files across direct requests and tasks delegated by ABot.";
  if (error) hint = "Couldn’t load projects. Your current workspace setting is unchanged.";
  else if (!available) hint = "Loading projects…";
  else if (unknown) hint = "This project is unavailable. Choose another project or use separate files for each session.";
  else if (!choices.length) hint = canCreate ? "Create a project to keep files together across sessions."
    : "Create a project in Projects to share files across sessions.";
  const fallback = available ? "Project unavailable" : "Current project";
  return `<div class="agents-project-picker">
    <label class="agents-label">Workspace
      <select name="${attr(name)}"${disabled || !available || (!choices.length && !projectId) ? " disabled" : ""}>
        <option value=""${projectId ? "" : " selected"}>No project · Files per session</option>
        ${unknown ? `<option value="${attr(projectId)}" selected disabled>${fallback}</option>` : ""}
        ${options.join("")}
      </select>
    </label>
    <p class="agents-hint">${hint}</p>
  </div>`;
}
