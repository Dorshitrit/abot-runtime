import { createProjectDiff } from "./project-diff.js";
import { canConfirmRestore } from "../controllers/project-restore-controller.js";

const actionLabels = { create: "Create", replace: "Replace", delete: "Delete", unchanged: "Already matches", unavailable: "Unavailable" };
const pageSize = 100;

export function createProjectRestoreDialog({ host, documentRoot, actions, isWorkFolder }) {
  function element(tag, className = "", text = "") {
    const node = documentRoot.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }
  function button(label, action, className = "") {
    const node = element("button", className, label);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
  }
  const dialog = element("dialog", "confirmation-dialog project-restore-dialog");
  dialog.setAttribute("aria-label", "Restore points");
  const content = element("div", "confirmation-content");
  const heading = element("header", "confirmation-heading");
  const close = button("×", actions.close, "confirmation-close");
  close.setAttribute("aria-label", "Close restore points");
  heading.append(element("h2", "", "Restore points"), close);
  const chooseLabel = element("label", "project-restore-field", "Saved version");
  const points = element("select", "project-restore-points");
  chooseLabel.append(points);
  points.addEventListener("change", () => actions.choosePoint(points.value));
  const group = element("fieldset", "project-restore-files");
  const legend = element("legend", "", "Choose files");
  const search = element("input", "project-restore-search");
  search.type = "search";
  search.placeholder = "Find a file";
  search.setAttribute("aria-label", "Find a saved file");
  const list = element("div", "project-restore-list");
  const more = button("Show more files", () => { visibleCount += pageSize; renderFiles(); });
  group.append(legend, search, list, more);
  const notice = element("p", "project-restore-status");
  notice.setAttribute("role", "status");
  const captureFailure = element("p", "project-restore-capture-failure", "ABot could not save a restore point at the start of the latest turn.");
  const retention = element("p", "project-restore-retention", "Work folder restore points are available for up to 7 days. Older points may expire sooner to make room for new ones.");
  const coverage = element("p", "project-restore-coverage");
  const detail = element("section", "project-restore-preview");
  const controls = element("div", "confirmation-actions");
  const preview = button("Preview selected files", () => actions.preview(), "project-restore-inspect");
  const confirm = button("Confirm restore", actions.confirm, "project-restore-confirm");
  controls.append(preview, confirm);
  content.append(heading, retention, captureFailure, chooseLabel, coverage, group, detail, notice, controls);
  dialog.append(content);
  host.appendChild(dialog);
  dialog.addEventListener("cancel", event => { event.preventDefault(); actions.close(); });

  let state;
  let visibleCount = pageSize;
  let checkboxes = [];
  function renderFiles() {
    const term = search.value?.trim().toLowerCase() || "";
    const matching = state.files.filter(file => file.path.toLowerCase().includes(term));
    list.replaceChildren();
    checkboxes = [];
    for (const file of matching.slice(0, visibleCount)) {
      const label = element("label");
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.value = file.id;
      checkbox.addEventListener("change", () => actions.toggleFile(file.id, checkbox.checked));
      const path = element("bdi", "", file.path);
      path.dir = "ltr";
      label.append(checkbox, path);
      list.appendChild(label);
      checkboxes.push(checkbox);
    }
    if (!matching.length && term) list.appendChild(element("span", "", "No matching files."));
    more.hidden = matching.length <= visibleCount;
    syncSelection();
  }
  search.addEventListener("input", () => { visibleCount = pageSize; renderFiles(); });
  function syncSelection() {
    for (const box of checkboxes) {
      box.checked = state.selected.includes(box.value);
      box.disabled = Boolean(state.busy) || (!box.checked && state.selected.length >= 32);
    }
    legend.textContent = state.selected.length ? "Choose files · " + state.selected.length + " selected (max 32)" : "Choose files";
  }
  function renderPoints() {
    const placeholder = element("option", "", "Choose a restore point");
    placeholder.value = ""; placeholder.disabled = true;
    points.replaceChildren(placeholder);
    for (const point of state.points) {
      const time = new Date(point.createdAt).toLocaleString();
      const option = element("option", "", time + (point.status === "partial" ? " · Partial" : ""));
      option.value = point.id; points.append(option);
    }
    points.value = state.pointId;
  }
  function renderPreview() {
    detail.replaceChildren();
    if (!state.preview) return;
    detail.appendChild(element("h3", "", isWorkFolder() ? "Changes to the work folder" : "Changes to the working tree"));
    if (!isWorkFolder()) detail.appendChild(element("p", "", "Staged changes are preserved."));
    const size = bytes => bytes === null ? "absent" : bytes.toLocaleString() + " bytes";
    for (const file of state.preview.files) {
      const row = element("section", "project-restore-change");
      row.appendChild(element("h4", "", actionLabels[file.action] + " · " + file.path));
      if (file.action !== "unavailable") row.appendChild(element("p", "", "Current: " + size(file.currentBytes) + " → Saved: " + size(file.savedBytes)));
      if (file.patch) row.appendChild(createProjectDiff({ documentRoot, file: { ...file, status: "text" } }));
      detail.appendChild(row);
    }
  }
  function render(next) {
    const previous = state;
    state = next;
    if (!state.open) {
      if (dialog.open) dialog.close();
      detail.replaceChildren(); list.replaceChildren(); points.replaceChildren(); checkboxes = [];
      return;
    }
    if (!dialog.open) dialog.showModal();
    retention.hidden = !isWorkFolder();
    captureFailure.hidden = !state.captureFailed;
    if (state.points !== previous?.points) renderPoints();
    points.value = state.pointId;
    const point = state.points.find(point => point.id === state.pointId);
    coverage.hidden = !point;
    if (point) {
      coverage.textContent = point.fileCount + " recorded files.";
      if (point.status === "partial") {
        const entries = point.skipped === 1 ? " entry skipped." : " entries skipped.";
        coverage.textContent += " Partial restore point. " + point.skipped + entries;
      }
    }
    if (state.files !== previous?.files) {
      search.value = ""; visibleCount = pageSize;
      renderFiles();
    } else syncSelection();
    if (state.preview !== previous?.preview) renderPreview();
    group.hidden = !state.files.length;
    group.disabled = Boolean(state.busy);
    points.disabled = Boolean(state.busy) || !state.points.length;
    preview.hidden = !state.files.length || Boolean(state.preview);
    preview.disabled = Boolean(state.busy) || !state.selected.length;
    confirm.hidden = !state.preview;
    confirm.disabled = Boolean(state.busy) || !canConfirmRestore(state.preview);
    notice.textContent = { points: "Loading restore points…", files: "Loading files…", preview: "Checking selected files…", apply: "Restoring selected files…" }[state.busy] || state.message;
  }
  return { render };
}
