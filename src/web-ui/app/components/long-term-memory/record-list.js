import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { renderMemoryIcon } from "./icons.js";
import { memoryActionButton } from "./action-button.js";
import { formatMemoryTimestamp, memoryOriginLabel } from "./view-model.js";

export function renderMemoryRecordList(view) {
  if (view.loading && view.items.length === 0) {
    return '<div class="memory-management-empty" role="status">Loading memories…</div>';
  }
  if (view.items.length === 0) {
    return `<div class="memory-management-empty">${escapeHtml(view.emptyMessage)}</div>`;
  }
  return `<div class="memory-record-list">${view.items
    .map((record) => renderMemoryRecord(record, view))
    .join("")}</div>`;
}

function renderMemoryRecord(record, view) {
  const deleting = view.mutation === `delete:${record.id}`;
  const mutationActive = Boolean(view.mutation);
  const edit = memoryActionButton("edit", "edit", "Edit memory", {
    id: record.id, disabled: !view.canWrite || mutationActive,
  });
  const remove = memoryActionButton("delete", "delete", deleting ? "Deleting memory" : "Delete memory", {
    id: record.id, disabled: mutationActive,
  });
  return `
    <article class="memory-record" data-memory-record-id="${escapeAttribute(record.id)}">
      <button class="memory-content-toggle" type="button"
        data-memory-management-action="toggle-content" aria-expanded="false" title="Expand memory">
        <span class="memory-record-content-text" dir="auto">${escapeHtml(record.content)}</span>
        <span class="memory-record-meta">
          ${renderOrigin(record)}
          <span aria-hidden="true">·</span>
          <time datetime="${escapeAttribute(record.updatedAt)}" title="Updated ${escapeAttribute(formatMemoryTimestamp(record.updatedAt))}">
            ${escapeHtml(formatMemoryTimestamp(record.updatedAt))}
          </time>
          ${renderMemoryIcon("expand")}
        </span>
      </button>
      <div class="memory-record-actions">${edit}${remove}</div>
      <div class="memory-record-details">
        ${renderTags(record.tags)}
        <time datetime="${escapeAttribute(record.createdAt)}">Created ${escapeHtml(formatMemoryTimestamp(record.createdAt))}</time>
        ${renderObservationSources(record.observationSources)}
      </div>
    </article>
  `;
}

function renderOrigin(record) {
  const icon = record.savedFromChat ? "chat" : {
    passive_observation: "computer",
    passive_response: "conversation",
    management_api: "api",
  }[record.origin] ?? "edit";
  const source = record.savedFromChat ? "Saved from chat" : memoryOriginLabel(record.origin);
  return `<span>${renderMemoryIcon(icon)}${escapeHtml(source)}</span>`;
}

function renderObservationSources(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return "";
  return `<details class="memory-observation-sources"><summary>Activity sources (${sources.length})</summary><ul>${sources.map((source) =>
    `<li>${escapeHtml(String(source.kind || "Observation"))} · ${escapeHtml(formatMemoryTimestamp(source.observedAt))}${source.reason ? ` · ${escapeHtml(String(source.reason))}` : ""}${source.certainty ? ` · ${escapeHtml(String(source.certainty))}` : ""}</li>`).join("")}</ul></details>`;
}

function renderTags(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return "";
  return `<div class="memory-record-tags" aria-label="Tags">${tags
    .map((tag) => `<span>${renderMemoryIcon("tag")}${escapeHtml(tag)}</span>`)
    .join("")}</div>`;
}
