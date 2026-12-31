import { escapeAttribute as attr, escapeHtml as html } from "../../lib/text-format.js";

function searchLocation(host) {
  if (host === "wsl_guest") return "WSL";
  if (host === "container") return "the container";
  return "the computer running ABot";
}
function emptyCatalog(host) {
  if (host === "wsl_guest") return "Windows models must also be accessible inside WSL.";
  if (host === "container") return "Mount your host model folder inside the container.";
  return "Check that Ollama has downloaded a model on this computer.";
}
function includesAlias(entry, search) {
  const alias = entry.model?.alias ?? entry.alias;
  return alias.toLowerCase().includes(search);
}
function candidateRow(entry, index, draft) {
  const alias = entry.model.alias;
  const nameTaken = draft.embedding?.alias === alias || draft.models.some(model => model.alias === alias);
  const addingEmbedding = entry.kind === "embedding";
  let label = "Add to chat";
  if (addingEmbedding) label = draft.embedding ? "Replace embedding" : "Use for embeddings";
  if (nameTaken) label = "Already added";
  return `<div class="llama-library-row"><span>${html(alias)}</span>
    <button type="button" class="runtime-setup-inline-action" data-llama-action="add-candidate:${index}"
      aria-label="${label} · ${attr(alias)}"${nameTaken ? " disabled" : ""}>${label}</button></div>`;
}

export function renderLibraryResults(state) {
  const query = state.search.trim().toLowerCase();
  const matching = state.candidates.map((entry, index) => ({ entry, index })).filter(({ entry }) => includesAlias(entry, query));
  const skipped = state.skipped.filter(entry => includesAlias(entry, query));
  const sections = [["chat", "Chat"], ["embedding", "Embeddings for memory and search"]];
  const groups = sections.map(([kind, label]) => {
    const rows = matching.filter(({ entry }) => entry.kind === kind);
    if (!rows.length) return "";
    return `<section><h4>${label} · ${rows.length}</h4>${rows.map(({entry, index}) => candidateRow(entry, index, state.draft)).join("")}</section>`;
  }).join("");
  if (!skipped.length) return groups || '<p class="runtime-setup-feedback" role="status">No matching models. Try another name.</p>';
  return groups + `<details data-llama-section="skipped"${query ? " open" : ""}><summary>Needs review · ${skipped.length}</summary>
    ${skipped.map(entry => `<p class="runtime-setup-feedback"><strong>${html(entry.alias)}</strong><br>${html(entry.reason)}</p>`).join("")}</details>`;
}

export function renderLibrary(state) {
  if (state.busy === "discover") return '<p class="runtime-setup-feedback" role="status">Reading local Ollama metadata…</p>';
  if (!state.discoveryComplete) return "";
  const location = searchLocation(state.catalogHost);
  if (!state.candidates.length && !state.skipped.length)
    return `<p class="runtime-setup-feedback llama-server-discovery-empty" role="status">No Ollama models were found where ABot is running (${location}). ${emptyCatalog(state.catalogHost)} You can add a GGUF below or connect to a running Ollama server instead.</p>`;
  return `<label class="runtime-setup-field"><span role="status">Ollama library on ${location} · ${state.candidates.length + state.skipped.length} found</span>
      <input type="search" data-llama-field="search" aria-label="Search local models" placeholder="Search by model name" value="${attr(state.search)}" autocomplete="off"></label>
    <div class="llama-server-candidates">${renderLibraryResults(state)}</div>`;
}
