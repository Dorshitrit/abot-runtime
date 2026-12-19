import { handleKnowledgeCandidateClick } from "../passive-learning/candidate-actions.js";
import {
  candidateListMarkup,
  handleKnowledgeClick,
  renderCandidateList,
} from "../passive-learning/knowledge-view.js";
import { renderMemoryIcon } from "./icons.js";

function candidatePanelMarkup() {
  return `<section class="memory-management-card memory-candidates" aria-label="Memory candidates">
    <div class="co-worker-knowledge-heading">
      <div>
        <h4>Learning candidates</h4>
        <p>ABot may see these details while learning. Until they become saved memories, ABot should not rely on them as facts when answering you.</p>
      </div>
      <button type="button" class="memory-icon-button" data-memory-candidates-refresh
        aria-label="Refresh candidates" title="Refresh candidates">${renderMemoryIcon("refresh")}</button>
    </div>
    ${candidateListMarkup()}
  </section>`;
}

export function mountMemoryCandidates(root, actions) {
  const panel = root?.querySelector('[data-memory-panel="candidates"]');
  if (!panel) return;
  const count = root.querySelector("[data-memory-candidates-count]");
  panel.innerHTML = candidatePanelMarkup();
  const refresh = panel.querySelector("[data-memory-candidates-refresh]");
  panel.addEventListener("click", (event) => {
    if (handleKnowledgeClick(panel, event)) return;
    if (handleKnowledgeCandidateClick(panel, event, actions)) return;
    if (refresh.contains(event.target)) void actions.refresh();
  });

  function render(snapshot) {
    if (!snapshot.memoryActive) return;
    const busy = snapshot.loadingCandidates || Boolean(snapshot.pendingCandidateId);
    refresh.disabled = busy;
    panel.setAttribute("aria-busy", String(busy));
    const showCount = snapshot.candidatesLoaded && !snapshot.candidateError;
    count.textContent = showCount ? `(${snapshot.candidates.length})` : "";
    renderCandidateList(panel, snapshot);
  }
  return { render };
}
