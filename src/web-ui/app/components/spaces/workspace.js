import { workspaceIcon } from "../workspace-icon.js";

const views = [
  ["discussion", "Discussion"],
  ["spec", "Shared spec"],
  ["history", "History"],
];

function renderSpaceTabs() {
  const tabs = views.map(([id, label]) => {
    const selected = id === "discussion";
    return `<button type="button" role="tab" class="view-tab" data-view="${id}" id="spaces-${id}-tab"
      aria-controls="spaces-${id}-panel" aria-selected="${selected}" tabindex="${selected ? 0 : -1}">${label}</button>`;
  });
  return `<div class="view-tabs-bar"><div class="view-tabs-list" role="tablist" aria-label="Space views">${tabs.join("")}</div></div>`;
}

function renderHeading() {
  return `<header class="spaces-heading">
    <div class="spaces-picker">
      <h2 data-sp="name" dir="auto"></h2>${workspaceIcon("down")}
      <select data-sp="picker" aria-label="Select space" hidden></select>
    </div>
    <div class="spaces-actions" data-sp="actions" hidden>
      <button type="button" class="workspace-link" data-sp="participants" aria-haspopup="dialog"
        aria-controls="spacesMembers" aria-label="Participants" title="Participants">
        <span class="spaces-stack" data-sp="preview" aria-hidden="true"></span>
        <span class="spaces-action-label" data-sp="count"></span>
      </button>
      <button type="button" class="workspace-action" data-sp="invite" aria-label="Add agent" title="Add agent">
        ${workspaceIcon("invite")}<span class="spaces-action-label">Add agent</span>
      </button>
    </div>
  </header>`;
}

function renderDiscussion() {
  return `<section class="spaces-discussion view-tab-panel" data-sp="discussion" role="tabpanel"
    id="spaces-discussion-panel" aria-labelledby="spaces-discussion-tab">
    <div class="spaces-discussion-head" data-sp="discussion-head">
      <h3 data-sp="topic" dir="auto"></h3>
      <button class="workspace-link" type="button" data-sp="stop" aria-label="End discussion" title="End discussion">
        ${workspaceIcon("stop")}<span class="spaces-action-label">End discussion</span>
      </button>
    </div>
    <div data-sp="timeline" class="spaces-timeline">
      <button class="workspace-link" type="button" data-sp="older" hidden>${workspaceIcon("up")}Older messages</button>
      <div data-sp="feed" class="spaces-feed" role="log" aria-label="Messages"></div>
      <p data-sp="quiet" class="spaces-muted"></p>
    </div>
    <div data-sp="composer" class="spaces-composer">
      <textarea data-sp="draft" aria-label="Message the space" placeholder="Message the space…" maxlength="2500" rows="1" dir="auto"></textarea>
      <div class="spaces-sender">
        <span class="spaces-initial" data-sp="initial" aria-hidden="true"></span><bdi data-sp="by"></bdi>
        <button type="button" data-sp="send" aria-label="Send message" disabled>${workspaceIcon("send")}</button>
      </div>
    </div>
    <div data-sp="ended" class="spaces-empty" hidden>
      ${workspaceIcon("chat")}<h3>Start a discussion</h3>
      <p>Choose a topic to start working with the agents in this space.</p>
      <button data-sp="start" class="workspace-action primary-button" type="button">${workspaceIcon("plus")}Start discussion</button>
    </div>
  </section>`;
}

function renderHistory() {
  return `<section data-sp="history" class="spaces-section view-tab-panel" role="tabpanel"
    id="spaces-history-panel" aria-labelledby="spaces-history-tab" hidden>
    <div data-sp="history-index">
      <h3 class="spaces-section-title">Past discussions</h3><div data-sp="history-list"></div>
      <button type="button" class="workspace-link" data-sp="history-more" hidden>Older discussions</button>
    </div>
    <div data-sp="archive" hidden>
      <div class="spaces-section-title"><button type="button" class="workspace-link" data-sp="history-back">${workspaceIcon("back")}All discussions</button>
        <button class="workspace-action" type="button" data-sp="copy-reference">${workspaceIcon("copy")}<span data-sp="copy-label">Copy discussion reference</span></button>
      </div>
      <input data-sp="reference" aria-label="Archived discussion reference" readonly hidden>
      <h3 data-sp="archive-title" dir="auto"></h3><small data-sp="archive-meta"></small>
      <button type="button" class="workspace-link" data-sp="archive-more" hidden>${workspaceIcon("up")}Older messages</button>
      <div class="spaces-feed" data-sp="archive-feed"></div>
    </div>
  </section>`;
}

export function mountSpacesWorkspace(dom, doc = document) {
  const button = doc.createElement("button");
  button.id = "spacesWorkspaceButton";
  button.type = "button";
  button.className = "rail-button";
  button.title = "Spaces";
  button.setAttribute("aria-controls", "spacesWorkspacePanel");
  button.innerHTML = `<span class="rail-icon" aria-hidden="true">${workspaceIcon("spaces")}</span><span class="rail-button-label">Spaces</span>`;
  dom.learningWorkspaceButton.after(button);
  const root = doc.createElement("section");
  root.id = "spacesWorkspacePanel";
  root.className = "workspace-page-panel spaces-panel";
  root.hidden = root.inert = true;
  root.setAttribute("aria-label", "Spaces");
  root.setAttribute("aria-hidden", "true");
  root.innerHTML = `
    <header class="workspace-page-header">
      <div class="workspace-page-heading"><h2>Spaces</h2></div>
      <button class="workspace-page-back" type="button" data-sp="create">${workspaceIcon("plus")}New space</button>
    </header>
    <div class="workspace-page-body">
      <div class="workspace-sheet spaces-sheet">
        <div data-sp="error" class="spaces-error" role="alert" hidden></div>
        ${renderHeading()}
        <div data-sp="empty" class="spaces-empty">${workspaceIcon("spaces")}<p data-sp="welcome" role="status">Loading spaces…</p></div>
        <div data-sp="room" class="spaces-room" hidden>
          ${renderSpaceTabs()}
          ${renderDiscussion()}
          <section data-sp="spec" class="spaces-section view-tab-panel" role="tabpanel" id="spaces-spec-panel" aria-labelledby="spaces-spec-tab" hidden>
            <div class="spaces-section-title"><h3>Sections</h3>
              <button class="workspace-action" data-sp="add-section" type="button">${workspaceIcon("plus")}Add section</button>
            </div>
            <div data-sp="sections"></div>
            <button class="workspace-link" type="button" data-sp="spec-more" hidden>More sections</button>
          </section>
          ${renderHistory()}
        </div>
      </div>
    </div>
    <dialog class="spaces-dialog" id="spacesMembers" data-sp="members" aria-labelledby="spacesMembersTitle">
      <div class="spaces-section-title"><h2 id="spacesMembersTitle">Participants</h2>
        <button class="workspace-link" type="button" data-sp="close-members" aria-label="Close participants">${workspaceIcon("close")}</button>
      </div>
      <div data-sp="roster"></div>
      <div class="spaces-dialog-actions"><button class="workspace-action" type="button" data-sp="invite-member">${workspaceIcon("invite")}Add agent</button></div>
    </dialog>`;
  dom.app.append(root);
  Object.assign(dom, { spacesWorkspaceButton: button, spacesWorkspacePanel: root });
  return { root, button, ui: name => root.querySelector(`[data-sp="${name}"]`) };
}
