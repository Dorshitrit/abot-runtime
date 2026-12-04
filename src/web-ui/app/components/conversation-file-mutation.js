/** A genuine user-submitted navigation keeps the local file authority's activation check. */
export function createFileMutationForm({ documentRoot, url, token, label, className, begin, field = "confirmation" }) {
  const form = documentRoot.createElement("form");
  form.method = "POST";
  form.action = url;
  const confirmation = documentRoot.createElement("input");
  confirmation.type = "hidden";
  confirmation.name = field;
  confirmation.value = token;
  const button = documentRoot.createElement("button");
  button.type = "submit";
  button.className = className;
  button.textContent = label;
  form.append(confirmation, button);
  form.addEventListener("submit", event => {
    const operation = begin();
    if (!operation) { event.preventDefault(); return; }
    const frame = documentRoot.createElement("iframe");
    frame.name = "abot-file-action-" + crypto.randomUUID();
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-forms allow-same-origin");
    form.target = frame.name;
    const close = () => {
      clearTimeout(timer);
      operation.signal.removeEventListener("abort", close);
      frame.remove();
    };
    const complete = ok => { close(); operation.settled(ok); };
    const timer = setTimeout(() => complete(false), 30_000);
    frame.addEventListener("load", () => {
      try {
        if (!frame.contentDocument || frame.contentDocument.URL === "about:blank") return;
        const marker = frame.contentDocument.querySelector('meta[name="abot-sandbox-file-action"]');
        complete(marker?.content === "ok");
      } catch { complete(false); }
    });
    operation.signal.addEventListener("abort", close, { once: true });
    documentRoot.body.appendChild(frame);
  });
  return form;
}
