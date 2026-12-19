import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { learningTimeLabel } from "./presentation.js";
import { candidateActionsMarkup } from "./candidate-actions.js";

const pageSize = 20;
const views = new WeakMap();
const promotionNote = "Save useful candidates yourself, or let automatic promotion wait for two independent reinforcements. Scores are model judgments, not probabilities.";

export function candidateListMarkup({ showPromotionNote = true } = {}) {
  return `
      <p class="co-worker-knowledge-note" data-learning-candidate-note role="status" hidden></p>
      <div class="co-worker-knowledge-list" data-learning-candidates></div>
      ${showPromotionNote ? `<p class="co-worker-knowledge-note">${promotionNote}</p>` : ""}
      <nav class="co-worker-knowledge-pagination" data-learning-pagination aria-label="Candidate pages" hidden>
        <button type="button" data-learning-knowledge-page="previous" aria-label="Previous candidates">Previous</button>
        <span data-learning-page-summary aria-live="polite"></span>
        <button type="button" data-learning-knowledge-page="next" aria-label="Next candidates">Next</button>
      </nav>`;
}

export function learningKnowledgeMarkup() {
  return `<div class="co-worker-knowledge" data-learning-knowledge>
    <section class="co-worker-knowledge-column" aria-label="Candidates">
      <div class="spark-knowledge-heading">
        <h4>Candidates <span data-learning-candidate-count></span></h4>
        <button type="button" data-learning-promotion-info aria-expanded="false" aria-controls="learning-promotion-note">
          <span data-learning-threshold></span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 11v5m0-9v.1"></path></svg>
        </button>
        <p id="learning-promotion-note" data-learning-promotion-note hidden>ABot can use candidates for learning before they become saved memories. ${promotionNote}</p>
        <p>Patterns from conversations and computer activity.</p>
      </div>
      ${candidateListMarkup({ showPromotionNote: false })}
    </section>
    <section class="co-worker-knowledge-column" aria-label="Established memory">
      <div class="spark-knowledge-heading">
        <h4>Established memory <span data-learning-saved-count></span></h4>
        <p>Recent memories learned from activity.</p>
      </div>
      <div class="spark-recent-memories">
        <div class="co-worker-knowledge-list" data-learning-saved></div>
        <button type="button" data-learning-memories aria-describedby="learning-history-note">Manage memories
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"></path></svg>
        </button>
        <span class="sr-only" id="learning-history-note" data-learning-history-note>Manage memories opens the full list.</span>
      </div>
    </section>
  </div>`;
}

export function renderLearningKnowledge(root, snapshot) {
  const host = root.querySelector("[data-learning-knowledge]");
  if (!host) return;
  const threshold = boundedScore(snapshot.status?.preferences?.maturation?.promotionScore) ?? 90;
  setText(host, "[data-learning-threshold]", `Promote at ${threshold}`);
  setText(host, "[data-learning-candidate-count]", String(snapshot.candidates?.length ?? 0));
  const view = renderCandidateList(root, snapshot, host);
  renderMemories(view);
}

export function renderCandidateList(root, snapshot, host = root) {
  let view = views.get(root);
  if (!view || view.host !== host || view.environmentId !== snapshot.environmentId) {
    view = { host, page: 0, environmentId: snapshot.environmentId };
    views.set(root, view);
  }
  view.snapshot = snapshot;
  renderCandidates(view);
  return view;
}

export function handleKnowledgeClick(root, event) {
  const button = event.target.closest?.("button[data-learning-knowledge-page], button[data-learning-promotion-info]");
  const view = views.get(root);
  if (!button || !view || !view.host.contains(button) || button.disabled) return false;
  if (button.hasAttribute("data-learning-promotion-info")) {
    const note = view.host.querySelector("[data-learning-promotion-note]");
    note.hidden = !note.hidden;
    button.setAttribute("aria-expanded", String(!note.hidden));
    return true;
  }
  const direction = button.dataset.learningKnowledgePage;
  if (direction !== "previous" && direction !== "next") return false;
  event.preventDefault();
  view.page += direction === "next" ? 1 : -1;
  renderCandidates(view);
  return true;
}

function renderCandidates(view) {
  const { host, snapshot } = view;
  const candidates = Array.isArray(snapshot.candidates) ? snapshot.candidates : [];
  view.page = Math.max(0, Math.min(view.page, Math.ceil(candidates.length / pageSize) - 1));
  const offset = view.page * pageSize;
  const note = snapshot.candidateActionError || (snapshot.candidateError ? `Candidates could not be refreshed: ${snapshot.candidateError}` : "");
  setText(host, "[data-learning-candidate-note]", note);
  host.querySelector("[data-learning-candidate-note]").hidden = !note;
  const empty = snapshot.loadingCandidates ? "Loading candidates…"
    : snapshot.candidateError ? "Candidates are unavailable. Refresh to try again."
      : "No candidates yet. Useful patterns will appear here as ABot learns.";
  const markup = candidates.length ? candidates.slice(offset, offset + pageSize).map(candidate => candidateMarkup(candidate, snapshot.pendingCandidateId)).join("")
    : `<p class="co-worker-knowledge-empty">${escapeHtml(empty)}</p>`;
  replaceList(view, "candidateMarkup", "[data-learning-candidates]", markup);
  host.querySelector("[data-learning-pagination]").hidden = candidates.length <= pageSize;
  setText(host, "[data-learning-page-summary]", candidates.length
    ? `${offset + 1}–${Math.min(offset + pageSize, candidates.length)} of ${candidates.length}` : "");
  host.querySelector('[data-learning-knowledge-page="previous"]').disabled = view.page === 0;
  host.querySelector('[data-learning-knowledge-page="next"]').disabled = offset + pageSize >= candidates.length;
}

function renderMemories(view) {
  const { snapshot, host } = view;
  const memories = Array.isArray(snapshot.status?.recentMemories) ? snapshot.status.recentMemories : [];
  setText(host, "[data-learning-saved-count]", memories.length ? String(memories.length) : "");
  const markup = memories.length ? memories.map((memory) => `<article class="co-worker-record">
    ${recordContentMarkup(memory.content)}
    <div class="co-worker-record-meta">${timeMarkup("Saved", memory.createdAt)}</div>
  </article>`).join("") : emptyMemoryMarkup(snapshot);
  replaceList(view, "memoryMarkup", "[data-learning-saved]", markup);
}

function emptyMemoryMarkup(snapshot) {
  if (!snapshot.status) return `<p>${snapshot.statusError ? "Saved insights could not be loaded." : "Loading saved insights…"}</p>`;
  return `<svg viewBox="0 0 56 50" aria-hidden="true">
    <path d="M15 8h26M10 13h36"></path>
    <rect x="5.5" y="18" width="45" height="27" rx="5"></rect>
    <path d="M34 18v13l4-3 4 3V18M13 29h10m-10 5h15"></path>
  </svg><p>No recent memories<span class="sr-only"> learned from activity</span></p>`;
}

function candidateMarkup(candidate, pendingCandidateId) {
  const score = boundedScore(candidate.score);
  const reinforcements = Array.isArray(candidate.reinforcements) ? candidate.reinforcements.length : 0;
  const evidenceMarkup = "<span>" + Math.min(2, reinforcements) + " / 2 independent reinforcements</span>";
  const dates = timeMarkup("Last reinforced", candidate.lastReinforcedAt) + timeMarkup("Expires", candidate.expiresAt);
  const scoreMarkup = score === null ? "Not scored" : `<meter min="0" max="100" value="${score}" aria-label="Model assessment: ${score} out of 100">${score}</meter><span>${score} / 100</span>`;
  return `<article class="co-worker-record" data-learning-candidate-id="${escapeAttribute(candidate.id)}">
    ${recordContentMarkup(candidate.content)}
    ${candidate.replacement ? '<p class="co-worker-knowledge-note">Suggested update to an existing memory.</p>' : ""}
    <div class="co-worker-record-footer"><span class="co-worker-record-score">${scoreMarkup}</span>
      ${dates || candidate.reason ? `<details class="co-worker-record-details"><summary aria-label="Why this candidate">Why<span> this candidate</span></summary>
        ${candidate.reason ? `<p class="co-worker-record-reason" dir="auto">${escapeHtml(candidate.reason)}</p>` : ""}
        <div class="co-worker-record-meta">${evidenceMarkup}${dates}</div></details>` : ""}
    </div>
    ${candidateActionsMarkup(candidate, pendingCandidateId)}
  </article>`;
}

function recordContentMarkup(value) {
  const text = typeof value === "string" ? value : "";
  if (text.length <= 240 && text.split("\n").length < 4)
    return `<p class="co-worker-record-content" dir="auto">${escapeHtml(text)}</p>`;
  return `<details class="co-worker-record-reading"><summary>
    <span class="co-worker-record-content" dir="auto">${escapeHtml(text)}</span>
    <span class="co-worker-record-read-more">Read more</span><span class="co-worker-record-read-less">Show less</span>
  </summary></details>`;
}

function boundedScore(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null;
}

function timeMarkup(label, value) {
  if (!Number.isFinite(Date.parse(value || ""))) return "";
  return `<span>${label} <time datetime="${escapeAttribute(value)}">${escapeHtml(learningTimeLabel(value))}</time></span>`;
}

function setText(root, selector, value) {
  const element = root.querySelector(selector);
  if (element.textContent !== value) element.textContent = value;
}

function replaceList(view, key, selector, markup) {
  if (view[key] === markup) return;
  view[key] = markup;
  view.host.querySelector(selector).innerHTML = markup;
}
