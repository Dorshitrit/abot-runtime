const percent = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });

export function createCompactionDivider(documentRoot, model, open) {
  const details = documentRoot.createElement("details");
  details.className = "conversation-compaction";
  details.dataset.status = model.status;
  details.open = open;

  const summary = documentRoot.createElement("summary");
  summary.setAttribute("dir", "ltr");
  const icon = documentRoot.createElement("span");
  icon.className = "conversation-compaction-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = '<svg viewBox="0 0 16 16"><path d="M2 8h12M8 1v4m-3-3 3 3 3-3M8 15v-4m-3 3 3-3 3 3"/></svg>';
  const label = documentRoot.createElement("span");
  label.className = "conversation-compaction-label";
  label.textContent = model.label;
  if (model.percentages) {
    const { beforePercent, afterPercent } = model.percentages;
    const change = documentRoot.createElement("span");
    change.className = "conversation-compaction-change";
    label.textContent += " ";
    change.textContent = "· " + percent.format(beforePercent) + "% → " + percent.format(afterPercent) + "%";
    label.appendChild(change);
  }
  const chevron = documentRoot.createElement("span");
  chevron.className = "conversation-compaction-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.innerHTML = '<svg viewBox="0 0 12 12"><path d="m3 5 3 3 3-3"/></svg>';
  summary.append(icon, label, chevron);
  const body = documentRoot.createElement("div");
  body.className = "conversation-compaction-details";
  body.setAttribute("dir", "auto");
  body.textContent = model.details;
  details.append(summary, body);
  return details;
}
