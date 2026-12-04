const spacesIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M15 9v11"/></svg>';
const inviteIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2m3-13v6m-3-3h6"/></svg>';

export function mountSpacesWorkspace(dom, doc = document) {
  const button = doc.createElement("button");
  button.id = "spacesWorkspaceButton";
  button.type = "button";
  button.className = "rail-button";
  button.title = "Spaces";
  button.setAttribute("aria-controls", "spacesWorkspacePanel");
  button.innerHTML = `<span class="rail-icon" aria-hidden="true">${spacesIcon}</span><span class="rail-button-label">Spaces</span>`;
  dom.learningWorkspaceButton.after(button);
  const root = doc.createElement("section");
  root.id = "spacesWorkspacePanel";
  root.className = "workspace-page-panel spaces-panel";
  root.hidden = root.inert = true;
  root.setAttribute("aria-label", "Spaces");
  root.setAttribute("aria-hidden", "true");
  root.innerHTML = `
    <header class="workspace-page-header"><h2>Spaces</h2><div class="toolbar-actions"><select data-sp="picker" aria-label="Select space" hidden></select><button type="button" data-sp="create">New space</button></div></header>
    <div data-sp="error" class="spaces-error" role="alert" hidden></div>
    <div data-sp="empty" class="spaces-empty"><h2>Spaces</h2><p data-sp="welcome" role="status">Loading spaces…</p></div>
    <div data-sp="room" class="spaces-room" hidden>
      <header class="spaces-heading"><div class="spaces-room-title"><span class="spaces-room-mark">${spacesIcon}</span><div><h2 data-sp="name" dir="auto"></h2><small data-sp="status"></small></div></div>
        <div class="spaces-actions"><button type="button" data-sp="participants" class="spaces-roster-toggle" aria-expanded="false" aria-controls="spacesMembers">Participants</button><button type="button" class="spaces-primary" data-sp="invite">${inviteIcon} Add agent</button></div></header>
      <div class="spaces-body"><div class="spaces-main">
      <div class="spaces-tabs" role="group" aria-label="Space views"><button type="button" data-view="discussion" aria-pressed="true">Discussion</button><button type="button" data-view="spec" aria-pressed="false">Shared spec</button><button type="button" data-view="history" aria-pressed="false">History</button></div>
      <section data-sp="discussion" class="spaces-discussion" aria-label="Discussion">
        <div class="spaces-discussion-head"><h3 data-sp="topic" dir="auto"></h3><button type="button" data-sp="stop">End discussion</button></div>
        <div data-sp="timeline" class="spaces-timeline"><button type="button" data-sp="older" hidden>Older messages</button><div data-sp="feed" class="spaces-feed" role="log" aria-label="Messages"></div><p data-sp="quiet" class="spaces-muted"></p></div>
        <div data-sp="composer" class="spaces-composer"><textarea data-sp="draft" aria-label="Message the space" placeholder="Message the space…" maxlength="2500" rows="2" dir="auto"></textarea><div><span data-sp="by"></span><button type="button" data-sp="send" aria-label="Send message" disabled>↑</button></div></div>
        <div data-sp="ended" class="spaces-empty" hidden><p>No active discussion</p><button data-sp="start" type="button">Start a discussion</button></div>
      </section>
      <section data-sp="history" class="spaces-section" aria-label="Discussion history" hidden><div data-sp="history-index"><h3>Discussion history</h3><div data-sp="history-list"></div><button type="button" data-sp="history-more" hidden>Older discussions</button></div>
        <div data-sp="archive" hidden><button type="button" data-sp="history-back">← All discussions</button><h3 data-sp="archive-title" dir="auto"></h3><small data-sp="archive-meta"></small><button type="button" data-sp="archive-more" hidden>Older messages</button><div class="spaces-feed" data-sp="archive-feed"></div></div></section>
      <section data-sp="spec" class="spaces-section" aria-label="Shared specification" hidden><div class="spaces-section-title"><h3>Shared spec</h3><button data-sp="add-section" type="button">Add section</button></div><div data-sp="sections"></div><button type="button" data-sp="spec-more" hidden>More sections</button></section>
      </div><aside class="spaces-members" id="spacesMembers" aria-label="Participants"><div class="spaces-section-title"><h3>Participants <small data-sp="count"></small></h3><button type="button" data-sp="close-members" class="spaces-roster-toggle" aria-label="Close participants">×</button></div><div data-sp="roster"></div></aside></div>
    </div>`;
  dom.app.append(root);
  Object.assign(dom, { spacesWorkspaceButton: button, spacesWorkspacePanel: root });
  return { root, button, ui: name => root.querySelector(`[data-sp="${name}"]`) };
}
