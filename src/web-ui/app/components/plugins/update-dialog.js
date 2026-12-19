import { renderUpdateDialog, renderUpdateReview } from "./update-rendering.js";

/** A review is tied to one environment and one exact plugin revision.
 * Changing the branch field or cancelling invalidates in-flight inspections. */
export function createUpdateDialog({
  reviewPluginUpdate,
  applyPluginUpdate,
  getEnvironmentId,
  beginRuntimeMutation,
  endRuntimeMutation,
  refreshRuntimeConfig,
  onConfigurationApplied,
  onConfigurationSettled,
  onUpdated,
  render,
}) {
  let dialog;
  let generation = 0;
  let applying = false;

  function cancel() {
    if (!dialog || applying) return;
    generation += 1;
    dialog.close();
    dialog.remove();
    dialog = null;
    endRuntimeMutation();
    onConfigurationSettled();
  }

  function open(root, pluginId, ref) {
    if (dialog || !root?.ownerDocument) return;
    if (!beginRuntimeMutation("plugin update")) return;
    const environment = getEnvironmentId();
    const panel = root.ownerDocument.createElement("dialog");
    dialog = panel;
    panel.className = "plugin-configuration-dialog plugin-update-dialog";
    panel.setAttribute("aria-label", "Update " + pluginId);
    panel.innerHTML = renderUpdateDialog(pluginId, ref);
    root.ownerDocument.body.append(panel);
    const form = panel.querySelector("[data-plugin-revision]");
    const field = form.elements.ref;
    const details = panel.querySelector("[data-plugin-update-details]");
    const status = panel.querySelector("[data-plugin-update-status]");
    const confirm = panel.querySelector("[data-plugin-update-confirm]");
    const close = panel.querySelector("[data-plugin-update-close]");
    let review;

    function current() {
      return dialog === panel && environment === getEnvironmentId();
    }

    function message(text, failed = false) {
      status.textContent = text;
      status.className = failed ? "error-text" : "";
    }

    function invalidate() {
      generation += 1;
      review = null;
      confirm.disabled = true;
      details.innerHTML = "";
      message("");
    }

    async function inspect() {
      if (!current() || applying) return;
      invalidate();
      const revision = field.value.trim();
      if (!revision) return;
      const request = generation;
      message("Reviewing the selected revision…");
      try {
        const result = await reviewPluginUpdate(
          { pluginId, ref: revision },
          environment,
        );
        if (request !== generation || !current()) return;
        if (result.review.pluginId !== pluginId)
          throw new Error("Unexpected plugin identity.");
        review = result.review;
        details.innerHTML = renderUpdateReview(review);
        confirm.disabled = review.blockers.length > 0;
        message("");
      } catch (error) {
        if (request !== generation || !current()) return;
        message(error.message || "Unable to review this revision.", true);
      }
    }

    async function apply() {
      if (!current() || applying || !review || confirm.disabled) return;
      applying = true;
      for (const control of panel.querySelectorAll("button, input"))
        control.disabled = true;
      message("Updating and checking activation…");
      let applied = false;
      try {
        const snapshot = await applyPluginUpdate(
          {
            pluginId,
            ref: review.source.ref,
            digest: review.digest,
            reviewId: review.reviewId,
            confirmed: true,
          },
          environment,
        );
        if (!current()) return;
        if (snapshot.activation?.status !== "ready")
          throw new Error(
            snapshot.activation?.message ||
              "The plugin could not be activated.",
          );
        applied = true;
        onUpdated(snapshot, pluginId + " updated.");
        await onConfigurationApplied();
        if (!current()) return;
        const refreshed = await refreshRuntimeConfig(
          "Plugin updated. Refresh configuration.",
        );
        if (!refreshed)
          throw new Error("Refresh configuration to see the latest changes.");
      } catch (error) {
        if (!current()) return;
        const prefix = applied ? "Plugin updated. " : "";
        message(
          prefix + (error.message || "The update could not be verified."),
          true,
        );
        close.textContent = "Close";
        if (!applied) {
          field.disabled = false;
          form.querySelector("button").disabled = false;
          review = null;
        }
        return;
      } finally {
        applying = false;
        close.disabled = false;
        if (current()) render();
        else cancel();
      }
      cancel();
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void inspect();
    });
    field.addEventListener("input", invalidate);
    confirm.addEventListener("click", () => void apply());
    close.addEventListener("click", cancel);
    panel.addEventListener("cancel", (event) => {
      event.preventDefault();
      cancel();
    });
    panel.showModal();
    if (ref) void inspect();
    else field.focus();
  }

  return { open, cancel, isOpen: () => Boolean(dialog) };
}
