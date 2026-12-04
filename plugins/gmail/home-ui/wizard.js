function googleLink(value, origin, pathname) {
  try {
    const url = new URL(value);
    if (url.origin === origin && url.pathname === pathname && !url.username && !url.password) return url.href;
  } catch { /* Missing or malformed link. */ }
  throw new Error("Google sign-in is unavailable. Close setup and try again.");
}

async function loadDesktopClient(file) {
  if (!file || file.size > 65_536) throw new Error("Choose the Desktop app JSON downloaded from Google Cloud (64 KiB maximum).");
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new Error("Choose a valid Google Cloud Desktop app JSON file."); }
  const details = data?.installed;
  if (typeof details?.client_id !== "string" || !details.client_id.endsWith(".apps.googleusercontent.com"))
    throw new Error("Choose a personal Desktop app client JSON from Google Cloud.");
  return { installed: { client_id: details.client_id, client_secret: details.client_secret } };
}

const markup = `<header class="home-widget-dialog-header"><h2 data-title></h2><button type="button" data-close class="home-text-button">Close</button></header>
  <div class="gmail-setup-body"><ol class="gmail-steps"><li>Personal setup</li><li>Client file</li><li>Google approval</li></ol>
  <div class="gmail-setup-main">
  <section data-step="0"><h3>Create your personal client</h3><p>Open Google Cloud with the Google account you want to connect. Choose your project, select <b>Desktop app</b>, keep <b>Use this client for an AI-powered agent</b> selected and download the JSON on the computer running ABot.</p>
  <a data-cloud target="_blank" rel="noopener noreferrer" class="home-text-button">Open Google Cloud ↗</a><button type="button" data-file-step>I have my JSON file</button></section>
  <section data-step="1" hidden><h3>Choose your client file</h3><p>Select your Desktop app JSON. When Google asks you to sign in, choose the same account you used to create this client.</p>
  <label>Client JSON <input type="file" data-file accept=".json,application/json"></label>
  <div><button type="button" data-continue disabled>Continue with Google ↗</button><button type="button" data-back class="home-text-button">Back</button></div></section>
  <section data-step="2" hidden><h3>Approve access in Google</h3><p data-permission></p>
  <a data-consent target="_blank" rel="noopener noreferrer" hidden>Open Google sign-in ↗</a><p data-pending role="status">Preparing sign-in…</p></section>
  <p role="alert" data-error hidden></p></div></div>`;

export function createGmailWizard({ doc, api, onConnected }) {
  return createGoogleDesktopWizard({ doc, api, onConnected, label: "Gmail", destination: "your inbox", dialogClass: "gmail-setup" });
}

export function createGoogleDesktopWizard({ doc, api, onConnected, label, destination, dialogClass }) {
  let dialog;
  let client;
  let attempt;
  let generation = 0;
  let fileRevision = 0;
  let timer;
  let pollRevision = 0;
  let visible = true;
  let step = 0;
  const get = selector => dialog.querySelector(selector);
  function error(message) {
    const target = get("[data-error]");
    target.textContent = message;
    target.hidden = !message;
  }
  function show(next) {
    step = next;
    for (const panel of dialog.querySelectorAll("[data-step]")) panel.hidden = Number(panel.dataset.step) !== next;
    [...dialog.querySelectorAll(".gmail-steps li")].forEach((li, index) => {
      if (next === index) li.setAttribute("aria-current", "step");
      else li.removeAttribute("aria-current");
    });
    error("");
  }
  function cancel(id) { if (id) void api.cancel(id).catch(() => {}); }
  function close() {
    generation++;
    fileRevision++;
    clearTimeout(timer);
    client = undefined;
    cancel(attempt);
    attempt = undefined;
    if (!dialog) return;
    dialog.close();
    dialog.remove();
    dialog = undefined;
  }
  function retry(message) {
    cancel(attempt);
    attempt = undefined;
    show(1);
    get("[data-continue]").disabled = !client;
    error(message);
    get("[data-continue]").focus();
  }
  async function poll() {
    clearTimeout(timer);
    if (!attempt || !visible || !dialog) return;
    const sequence = ++pollRevision;
    const revision = generation;
    const id = attempt;
    try {
      const status = await api.status(undefined, id);
      if (generation !== revision || attempt !== id || sequence !== pollRevision) return;
      if (status.phase === "failed") return retry(status.error || "Google approval was not completed.");
      if (status.connected && status.phase !== "pending") {
        attempt = undefined;
        close();
        onConnected();
        return;
      }
      if (status.phase !== "pending") return retry("The sign-in attempt has ended. You can start again.");
    } catch (cause) {
      if (generation !== revision || attempt !== id || sequence !== pollRevision) return;
      if (cause.status === 404 || cause.status === 409 || cause.status === 403) return retry("The sign-in attempt is no longer available.");
      error("Waiting to reconnect to ABot…");
    }
    if (visible) timer = setTimeout(poll, 1200);
  }
  async function start() {
    if (!client || step !== 1) return;
    const revision = ++generation;
    let popup;
    try {
      popup = doc.defaultView?.open?.("about:blank", "_blank");
      if (popup) popup.opener = null;
    } catch { popup?.close(); popup = null; } // The dialog also offers a direct sign-in link.
    show(2);
    const anchor = get("[data-consent]");
    anchor.removeAttribute("href");
    anchor.hidden = true;
    get("[data-pending]").textContent = "Preparing sign-in…";
    try {
      const result = await api.connect(client);
      if (generation !== revision) { popup?.close(); cancel(result.attemptId); return; }
      attempt = result.attemptId;
      const url = googleLink(result.authorizationUrl, "https://accounts.google.com", "/o/oauth2/v2/auth");
      anchor.href = url;
      anchor.hidden = false;
      get("[data-pending]").textContent = "Waiting for Google approval…";
      try { if (popup && !popup.closed) popup.location.replace(url); }
      catch { popup?.close(); }
      anchor.focus();
      void poll();
    } catch (cause) {
      popup?.close();
      if (generation === revision) retry(cause.message);
    }
  }
  function open(setupUrl) {
    if (dialog) return;
    dialog = doc.createElement("dialog");
    dialog.className = "home-widget-dialog " + dialogClass;
    dialog.setAttribute("aria-label", "Connect " + label);
    dialog.innerHTML = markup;
    get("[data-title]").textContent = "Connect " + label;
    get("[data-permission]").textContent = `Choose your account and approve read-only ${label} access in your browser. Return here to see ${destination}.`;
    try { get("[data-cloud]").href = googleLink(setupUrl, "https://console.cloud.google.com", "/auth/overview/personal"); }
    catch { get("[data-cloud]").hidden = true; }
    get("[data-close]").addEventListener("click", close);
    dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
    get("[data-file-step]").addEventListener("click", () => { show(1); get("[data-file]").focus(); });
    get("[data-back]").addEventListener("click", () => { show(0); get("[data-file-step]").focus(); });
    get("[data-file]").addEventListener("change", async event => {
      const revision = ++fileRevision;
      client = undefined;
      get("[data-continue]").disabled = true;
      error("");
      try {
        const value = await loadDesktopClient(event.target.files?.[0]);
        if (revision !== fileRevision) return;
        client = value;
        get("[data-continue]").disabled = false;
      } catch (cause) { if (revision === fileRevision) error(cause.message); }
    });
    get("[data-continue]").addEventListener("click", start);
    doc.body.append(dialog);
    show(0);
    dialog.showModal();
  }
  return { open, close, setVisible(value) {
    if (visible === value) return;
    visible = value;
    if (visible) void poll(); else clearTimeout(timer);
  } };
}
