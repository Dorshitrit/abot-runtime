import { handleKnowledgeCandidateClick } from "../passive-learning/candidate-actions.js";
import {
  candidateListMarkup,
  handleKnowledgeClick,
  renderCandidateList,
} from "../passive-learning/knowledge-view.js";
import { renderMemoryIcon } from "./icons.js";

function candidatePanelMarkup() {
  return `<section class="memory-management-card memory-candidates co-worker-knowledge" aria-label="Memory candidates">
    <div class="co-worker-knowledge-heading">
      <div>
        <h4>Review candidates</h4>
        <p>Save a detail now or let ABot wait for two independent confirmations.</p>
      </div>
      <button type="button" class="memory-icon-button" data-memory-candidates-refresh
        aria-label="Refresh candidates" title="Refresh candidates">${renderMemoryIcon("refresh")}</button>
    </div>
    ${candidateListMarkup({ showPromotionNote: false })}
    <p class="co-worker-knowledge-note memory-candidate-hint">Candidates are tentative until saved. Scores reflect the model’s assessment.</p>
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
    count.textContent = showCount ? String(snapshot.candidates.length) : "";
    renderCandidateList(panel, snapshot);
  }
  return { render };
}
