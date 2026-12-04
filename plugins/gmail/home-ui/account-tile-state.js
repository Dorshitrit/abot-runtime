export function renderAccountState(container, { title, detail }) {
  const doc = container.ownerDocument;
  const state = doc.createElement("div");
  state.className = "home-account-state";
  state.setAttribute("role", "status");
  const heading = doc.createElement("strong");
  heading.className = "home-account-title";
  heading.textContent = title;
  state.append(heading);
  if (detail) {
    const description = doc.createElement("span");
    description.className = "home-account-detail";
    description.textContent = detail;
    state.append(description);
  }
  container.append(state);
}
