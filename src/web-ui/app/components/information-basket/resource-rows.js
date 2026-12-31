import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { basketIndexedTime, basketSize, basketStatusGroup, basketStatusLabel, isBasketSourceWorking } from "../../lib/information-basket-presentation.js";
import { workspaceIcon } from "../workspace-icon.js";
import { basketIcon } from "./icons.js";

export function renderBasketSourceRows(snapshot) {
  return snapshot.visibleSources.map((source) => {
    const id = escapeAttribute(source.sourceId);
    const disabled = snapshot.mutation ? "disabled" : "";
    const reindexDisabled = snapshot.mutation || isBasketSourceWorking(source) ? "disabled" : "";
    const action = `<button type="button" class="workspace-link" data-basket-reindex="${id}" aria-label="Re-index ${escapeAttribute(source.displayName)}" title="Re-index" ${reindexDisabled}>${workspaceIcon("refresh")}</button>`;
    return `<tr><td class="basket-check-cell"><input type="checkbox" data-basket-select="${id}" aria-label="Select ${escapeAttribute(source.displayName)}" ${disabled}></td>
      <td><div class="basket-source-cell"><span class="basket-file-icon">${basketIcon("file")}</span><div><button type="button" class="basket-source-name" data-basket-detail="${id}" dir="auto">${escapeHtml(source.displayName)}</button><span class="basket-source-path" dir="ltr">${escapeHtml(source.path)}</span></div></div></td>
      <td><span class="basket-status basket-status-${basketStatusGroup(source)}"><span aria-hidden="true"></span>${basketStatusLabel(source.status)}</span></td>
      <td class="basket-time-cell">${escapeHtml(basketIndexedTime(source.indexedAt))}</td>
      <td class="basket-row-actions">${action}<button type="button" class="workspace-link basket-remove" data-basket-remove="${id}" aria-label="Remove ${escapeAttribute(source.displayName)} from basket" title="Remove from basket" ${disabled}>${basketIcon("remove")}</button></td></tr>`;
  }).join("");
}

export function renderBasketSourceDetails(source) {
  if (!source) return "";
  return `<div class="basket-detail-heading"><h3 dir="auto">${escapeHtml(source.displayName)}</h3><button type="button" class="workspace-link" data-basket-detail="">Close details</button></div>
    <dl class="basket-detail-grid"><div><dt>Source path</dt><dd dir="ltr">${escapeHtml(source.path)}</dd></div><div><dt>Status</dt><dd>${basketStatusLabel(source.status)}</dd></div><div><dt>Size</dt><dd>${basketSize(source.sizeBytes)}</dd></div><div><dt>Indexed sections</dt><dd>${source.chunkCount}</dd></div><div><dt>Last indexed</dt><dd>${escapeHtml(basketIndexedTime(source.indexedAt))}</dd></div></dl>
    ${source.reason ? `<p class="basket-source-reason" role="status">${escapeHtml(source.reason)}</p>` : ""}
    <p class="basket-note">The original file stays at this path. Removing this resource only removes it from your basket.</p>`;
}
