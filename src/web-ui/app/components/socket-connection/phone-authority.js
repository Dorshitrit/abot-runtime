import { safePhonePairingError } from "./presentation.js";

/** Local-only phone enrollment. Invitation bytes live only in this open panel. */
export function createPhoneAuthorityPanel({ documentRoot, client, parent, isCurrent }) {
  const panel = documentRoot.createElement("section");
  panel.className = "socket-phone-authority";
  panel.hidden = true;
  panel.innerHTML = `<h3>Remote phone access</h3><p data-phone="status" role="status"></p>
    <p data-phone="identity" hidden></p><div data-phone="invitation" hidden>
    <img data-phone="qr" alt="One-time code to pair this computer with your phone">
    <p>Unlock the updated ABot app and scan this code to connect both the phone and this computer. Keep it private. It expires within five minutes.</p>
    <details><summary>Manual pairing code</summary><textarea data-phone="payload" readonly spellcheck="false" aria-label="One-time pairing code"></textarea></details></div>
    <p data-phone="confirmation" hidden>Revoke this phone’s remote access? Accepted work may continue. Local access remains available.</p>
    <div class="socket-phone-actions"><button type="button" data-phone="refresh">Refresh</button>
    <button type="button" data-phone="invite" hidden>Pair phone</button>
    <button type="button" data-phone="revoke" hidden>Revoke phone</button>
    <button type="button" data-phone="confirm" hidden>Confirm revocation</button>
    <button type="button" data-phone="cancel" hidden>Keep phone</button></div>`;
  parent.appendChild(panel);
  const fields = Object.fromEntries(Array.from(panel.querySelectorAll("[data-phone]"), node => [node.dataset.phone, node]));
  let session, authority, connectionRevision, generation = 0, busy = false, timer, pollTimer, invitationDeadline = 0;

  function clearInvitation() {
    clearTimeout(timer);
    clearTimeout(pollTimer);
    invitationDeadline = 0;
    fields.invitation.hidden = true;
    fields.qr.removeAttribute("src");
    fields.payload.value = "";
  }
  function confirmation(value) {
    fields.confirmation.hidden = fields.confirm.hidden = fields.cancel.hidden = !value;
    fields.revoke.hidden = value || authority?.state !== "paired";
  }
  function active(s, g) { return session === s && generation === g && isCurrent(s); }
  function controls() {
    for (const key of ["refresh", "invite", "revoke", "confirm", "cancel"]) fields[key].disabled = busy;
  }
  function present(value) {
    authority = value;
    const paired = value?.state === "paired";
    fields.status.textContent = paired
      ? "Only the paired phone can authorize remote requests."
      : "Remote requests are blocked until you pair a phone with a compatible ABot app. Local use remains available.";
    if (!paired && invitationDeadline) fields.status.textContent = "Waiting for your phone to finish pairing…";
    fields.invite.hidden = paired || Boolean(invitationDeadline);
    fields.identity.hidden = !paired;
    fields.identity.textContent = paired ? `${value.deviceName || "Paired phone"} · ${value.phoneKeyId}` : "";
    confirmation(false);
    if (paired) clearInvitation();
  }
  async function refresh() {
    if (!session || busy) return;
    const s = session, g = generation;
    busy = true; controls();
    try {
      const { authority: value } = await client.getSocketPhoneAuthority(s.environment);
      if (!active(s, g)) return;
      if (!Number.isSafeInteger(value?.revision) || !["paired", "unpaired"].includes(value.state)) throw new Error();
      present(value);
    } catch {
      if (active(s, g)) {
        authority = null; clearInvitation();
        fields.invite.hidden = fields.revoke.hidden = true;
        fields.status.textContent = "Phone access could not be verified. Remote requests remain protected. Refresh or update this Runtime.";
      }
    } finally {
      if (active(s, g)) {
        busy = false; controls();
        clearTimeout(pollTimer);
        if (invitationDeadline) pollTimer = setTimeout(refresh, 1500);
      }
    }
  }
  async function change(action) {
    if (!session || !authority || busy) return;
    const s = session, g = generation;
    busy = true; clearInvitation(); controls();
    try {
      const result = await client.changeSocketPhoneAuthority(action, authority.revision, s.environment);
      if (!active(s, g)) return;
      if (action === "revoke") { present(result.authority); return; }
      if (typeof result.payload !== "string" || !result.qrDataUrl?.startsWith("data:image/svg+xml;base64,") ||
          result.invitation?.type !== "abot-pairing" || result.invitation.version !== 2 ||
          !Number.isSafeInteger(result.invitation.expiresAt) || result.invitation.expiresAt <= Date.now()) throw new Error();
      invitationDeadline = result.invitation.expiresAt;
      fields.payload.value = result.payload;
      fields.qr.src = result.qrDataUrl;
      fields.invitation.hidden = false;
      fields.invite.hidden = true;
      fields.status.textContent = "Waiting for your phone to finish pairing…";
      pollTimer = setTimeout(refresh, 1500);
      timer = setTimeout(() => {
        if (!active(s, g)) return;
        clearInvitation(); fields.status.textContent = "The pairing code expired. Refresh to create another.";
      }, Math.max(0, result.invitation.expiresAt - Date.now()));
    } catch (error) {
      if (active(s, g)) fields.status.textContent = safePhonePairingError(error);
    } finally { if (active(s, g)) { busy = false; controls(); } }
  }
  panel.addEventListener("click", event => {
    const action = event.target.closest?.("button")?.dataset.phone;
    if (action === "refresh") void refresh();
    if (action === "invite") void change("invite");
    if (action === "revoke") confirmation(true);
    if (action === "cancel") confirmation(false);
    if (action === "confirm") void change("revoke");
  });
  return {
    show(s) {
      panel.hidden = false;
      if (session === s && connectionRevision === s.status?.revision) return;
      connectionRevision = s.status?.revision;
      session = s; generation++; busy = false; authority = null; clearInvitation();
      fields.status.textContent = "Checking remote phone access…";
      void refresh();
    },
    clear() {
      session = null; generation++; authority = null; connectionRevision = undefined; busy = false;
      clearInvitation(); panel.hidden = true; confirmation(false);
    },
  };
}
