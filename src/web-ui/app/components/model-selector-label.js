const executionRoutes = new Map([
  ["supervisor-worker-v1", { label: "Super", name: "Supervisor" }],
  ["execution-agent-v1", { label: "EA", name: "Execution Agent" }],
]);

/** On narrow screens a size tag can stand alone only if it identifies one choice. */
function uniqueSizeTag(model, options) {
  const tag = /^[^:\s]+:(\d+(?:\.\d+)?b)$/i.exec(model)?.[1];
  if (!tag) return;
  const matches = options.filter(({ label }) => label.split(":").at(-1).toLowerCase() === tag.toLowerCase());
  if (matches.length !== 1 || matches[0].disabled) return;
  return tag;
}

/** Project catalog metadata without inferring a route from the model name. */
export function renderSelectedModelLabel({
  valueLabel, button, documentRoot, provider, model, executionPolicy, options = [],
}) {
  const route = executionRoutes.get(executionPolicy);
  const identity = provider ? `${provider} / ${model}` : model;
  const description = route ? `; Next request route: ${route.name}` : "";
  button.title = `Model: ${identity}${description}`;
  button.setAttribute("aria-label", button.title);
  valueLabel.classList.add("model-select-value");
  const ambiguous = options.filter(option => option.label === model).length > 1;
  valueLabel.classList.toggle("model-select-ambiguous", ambiguous);
  valueLabel.replaceChildren();
  if (provider) {
    const label = documentRoot.createElement("span");
    label.className = "model-select-provider";
    label.textContent = provider;
    const separator = documentRoot.createElement("span");
    separator.className = "model-select-separator";
    separator.textContent = " / ";
    valueLabel.append(label, separator);
  }
  const label = documentRoot.createElement("span");
  label.className = "model-select-name";
  const tag = !button.disabled && uniqueSizeTag(model, options);
  if (tag) {
    const prefix = documentRoot.createElement("span");
    prefix.className = "model-select-prefix";
    prefix.textContent = model.slice(0, -tag.length);
    const size = documentRoot.createElement("span");
    size.textContent = tag;
    label.append(prefix, size);
  } else label.textContent = model;
  valueLabel.append(label);
  if (!route) return;
  const indicator = documentRoot.createElement("span");
  indicator.className = "model-select-route";
  indicator.textContent = route.label;
  indicator.title = `Next request route: ${route.name}`;
  valueLabel.append(indicator);
}
