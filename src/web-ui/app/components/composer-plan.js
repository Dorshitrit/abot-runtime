import { planStepLabel, presentComposerPlan } from "../lib/composer-plan-presentation.js";

const STATUS_LABELS = {
  pending: "Pending",
  active: "In progress",
  done: "Completed",
  waiting: "Waiting for approval",
  blocked: "Blocked",
  superseded: "Superseded",
};

export function createComposerPlan({
  container,
  documentRoot = globalThis.document,
} = {}) {
  if (!container || !documentRoot) return { render() {}, reset() {} };

  function element(tag, className, value = "") {
    const node = documentRoot.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  }

  function icon(className, path) {
    const node = element("span", className);
    node.setAttribute("aria-hidden", "true");
    node.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
    return node;
  }

  const details = element("details", "composer-plan-details");
  const summary = element("summary", "composer-plan-toggle");
  const symbol = icon("composer-plan-symbol", "M3 6l1.5 1.5L7.5 4M11 6h10M3 12l1.5 1.5 3-3.5M11 12h10M3 18l1.5 1.5 3-3.5M11 18h10");
  const label = element("span", "composer-plan-label", "Plan");
  const preview = element("span", "composer-plan-preview");
  const title = element("span", "composer-plan-title");
  preview.setAttribute("dir", "auto");
  title.setAttribute("dir", "auto");
  const progress = element("span", "composer-plan-progress");
  progress.setAttribute("aria-hidden", "true");
  const counter = element("span", "composer-plan-counter");
  const compact = element("span", "composer-plan-compact");
  const chevron = icon("composer-plan-chevron", "m6 9 6 6 6-6");
  summary.append(symbol, label, preview, title, progress, counter, compact, chevron);

  const body = element("div", "composer-plan-body");
  const description = element("p", "composer-plan-description");
  description.setAttribute("dir", "auto");
  const list = element("ol", "composer-plan-items");
  const placeholder = element("p", "composer-plan-placeholder", "Preparing tasks...");
  const decision = element("div", "composer-plan-decision");
  const request = element("span", "composer-plan-request");
  request.setAttribute("dir", "auto");
  const review = element("button", "composer-plan-review", "Review");
  review.type = "button";
  decision.append(request, review);
  body.append(description, list, placeholder);
  details.append(summary, body, decision);
  const announcement = element("span", "sr-only");
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-atomic", "true");
  container.classList.add("composer-plan");
  container.replaceChildren(details, announcement);

  let currentTurnKey = "";
  let renderedItems = "";
  let approval = null;
  review.addEventListener("click", () => {
    if (!approval?.isConnected) return;
    details.open = false;
    approval.setAttribute("tabindex", "-1");
    approval.focus({ preventScroll: true });
    approval.scrollIntoView({ block: "start", inline: "nearest" });
  });

  function reset() {
    container.hidden = true;
    container.dataset.requestId = "";
    details.open = false;
    body.scrollTop = 0;
    currentTurnKey = "";
    renderedItems = "";
    approval = null;
    for (const node of [preview, title, description, counter, compact, request, announcement]) node.textContent = "";
    summary.removeAttribute("aria-label");
    preview.removeAttribute("title");
    title.removeAttribute("title");
    list.replaceChildren();
    progress.replaceChildren();
  }

  function createStep(item, state) {
    const row = element("li", "composer-plan-item is-" + state);
    row.dataset.itemId = item.id;
    if (state === "active" || state === "waiting") row.setAttribute("aria-current", "step");
    const mark = icon("composer-plan-status", "m5 12 4 4L19 6");
    const { text, file } = planStepLabel(item.title);
    const step = element("span", "composer-plan-item-title", text);
    step.setAttribute("dir", "auto");
    row.append(mark, step);
    if (file) {
      step.setAttribute("title", item.title);
      row.append(element("bdi", "composer-plan-file", file));
    }
    const status = element("span", "composer-plan-item-status", STATUS_LABELS[state]);
    if (state !== "blocked" && state !== "superseded") status.classList.add("sr-only");
    row.append(status);
    return row;
  }

  function renderItems(model, view) {
    const signature = JSON.stringify([model.items, model.completed, model.total, view.states]);
    if (signature === renderedItems) return;
    const scrollTop = body.scrollTop;
    const rows = model.items.map((item, i) => createStep(item, view.states[i]));
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    placeholder.hidden = rows.length > 0;
    progress.hidden = model.total === 0;
    const segments = view.segments.map((state) => element("i", "is-" + state));
    if (!segments.length && model.total) {
      const fill = element("i", "composer-plan-fill");
      fill.style.setProperty("--plan-complete", Math.min(100, model.completed / model.total * 100) + "%");
      segments.push(fill);
    }
    progress.replaceChildren(...segments);
    body.scrollTop = scrollTop;
    renderedItems = signature;
  }

  function render(model, { live = false, stopped = false, approvalCard = null } = {}) {
    if (!model) {
      if (currentTurnKey) reset();
      return;
    }
    if (currentTurnKey !== model.turnKey) {
      details.open = false;
      body.scrollTop = 0;
      currentTurnKey = model.turnKey;
    }
    approval = approvalCard;
    const view = presentComposerPlan(model, { waiting: Boolean(approval), live, stopped });
    container.hidden = false;
    container.dataset.requestId = model.requestId;
    details.classList.toggle("is-live", live && !approval);
    details.classList.toggle("is-waiting", Boolean(approval));
    details.classList.toggle("is-complete", model.previewStatus === "done" && !approval && !stopped);
    preview.textContent = view.headline;
    preview.setAttribute("title", view.headline);
    title.textContent = view.expanded;
    title.setAttribute("title", view.expanded);
    description.textContent = view.description;
    description.hidden = !view.description;
    counter.textContent = view.counter;
    counter.hidden = !view.counter;
    compact.textContent = model.total ? model.completed + "/" + model.total : "";
    compact.hidden = !view.counter;
    decision.hidden = !approval;
    request.textContent = approval ? approval.querySelector(".approval-message-title")?.textContent || "Permission request" : "";
    renderItems(model, view);
    const update = [view.headline, view.counter].filter(Boolean).join(", ");
    summary.setAttribute("aria-label", "Plan, " + update);
    if (announcement.textContent !== update) announcement.textContent = update;
  }

  reset();
  return { render, reset };
}
