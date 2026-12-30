import { escapeHtml as html } from "../../lib/text-format.js";

export function isStandaloneAgentConversation(detail) {
  if (typeof detail?.standaloneConversation === "boolean") return detail.standaloneConversation;
  const missionId = detail?.mission?.id;
  if (!missionId) return false;
  const origin = detail.messages?.find((message) => message.missionId === missionId);
  return origin?.role === "user" && origin.purpose === "conversation";
}

export function isPausedAgentTask(detail) {
  return detail?.status === "awaiting_user_decision" && !detail.pendingUserQuestionId && !isStandaloneAgentConversation(detail);
}

export function pausedAgentChatBlock(detail) {
  if (detail?.recovery?.budgetStopping) return "The work session is stopping. Wait for its final status before sending another message.";
  if (detail?.status !== "awaiting_user_decision" || detail.pendingUserQuestionId) return null;
  if (detail.recovery && "pausedChatBlock" in detail.recovery) return detail.recovery.pausedChatBlock;
  if (isStandaloneAgentConversation(detail)) return "Use Continue conversation to review the previous reply first.";
  return hasUnknownAgentOutcome(detail) ? "The previous outcome or cost is unknown. Review the task before sending another message." : null;
}

function recoveryPrompt(state) {
  if (state.conversation) {
    return state.unknown ? "The previous reply may already have been sent. Check the conversation before requesting a new reply."
      : "Enter a message to continue this conversation.";
  }
  if (state.unknown) return "Some actions may already have run. Review the saved work and specify what to do next.";
  if (state.action === "steer") return "Update the current goal. Your agent keeps its session history.";
  return "Add your answer or decision to continue the task.";
}

function recoveryActionLabel(state) {
  if (state.busy) return "Saving…";
  if (state.conversation) return state.unknown ? "Authorize new reply" : "Continue conversation";
  if (state.unknown) return "Authorize new work";
  return state.action === "steer" ? "Update task" : "Continue task";
}

export function hasUnknownAgentOutcome(detail) {
  // Existing clients receive this flag when an earlier outcome or cost is unknown.
  if (detail.recovery?.requiresNewBudget !== undefined) return detail.recovery.requiresNewBudget === true;
  return detail.attempts?.some((attempt) => attempt.status === "unknown" && !attempt.userResolved) === true;
}
function readRecoveryDraft(saved, mission) {
  let snapshot;
  try { snapshot = JSON.parse(saved.onboarding || "null"); } catch { /* Older drafts can be text-only. */ }
  if (snapshot?.missionId && (snapshot.missionId !== mission?.id || snapshot.missionRevision !== mission.revision)) return "";
  return saved.text || "";
}

export function createAgentRecovery({ view, drafts, getScope, act }) {
  let state = null;
  const draftKey = () => `${state.selected}:${state.action}`;
  function render() {
    const panel = view.query("[data-agents-recovery]"); panel.hidden = !state;
    if (!state) return;
    const messageLabel = state.conversation ? "Your message" : state.action === "steer" ? "Updated task" : "Your answer";
    panel.innerHTML = `<form data-agents-form="recovery">
      <p>${recoveryPrompt(state)}</p>
      <label class="agents-label">${messageLabel}<textarea name="recoveryText" dir="auto" spellcheck="false" rows="2" required maxlength="4000">${html(state.text)}</textarea></label>
      <p class="agents-error">${html(state.error || "")}</p>
      <button type="submit" class="agents-primary" ${state.busy ? "disabled" : ""}>${recoveryActionLabel(state)}</button>
      <button type="button" class="agents-plain" data-agents-action="close-recovery">Keep waiting</button>
    </form>`;
  }
  async function persist() {
    if (!state) return;
    const { missionId, missionRevision } = state;
    await drafts.write(state.environment, draftKey(), { text: state.text, onboarding: JSON.stringify({ missionId, missionRevision }) });
  }
  return {
    isOpen: () => Boolean(state),
    sync(detail) {
      if (!state || state.busy) return;
      if (state.missionId === detail.mission?.id && state.missionRevision === detail.mission?.revision && detail.status === "awaiting_user_decision" && state.unknown === hasUnknownAgentOutcome(detail)) return;
      state = null; render();
    },
    open(detail, action = "resume") {
      const scope = getScope();
      const saved = drafts.read(scope.environment, `${scope.selected}:${action}`);
      state = { ...scope, text: readRecoveryDraft(saved, detail.mission), missionId: detail.mission?.id, missionRevision: detail.mission?.revision,
        action, conversation: isStandaloneAgentConversation(detail), unknown: hasUnknownAgentOutcome(detail),
        error: "" };
      render(); view.query('textarea[name="recoveryText"]').focus();
    },
    async change(target) {
      if (!state || state.busy || target.name !== "recoveryText") return;
      state.text = target.value;
      await persist();
    },
    async submit() {
      if (!state || state.busy) return;
      if (!state.text.trim()) { state.error = "Add your decision before continuing."; render(); return; }
      const pending = state; state.busy = true; render();
      try {
        await persist();
        if (pending !== state || pending.environment !== getScope().environment || pending.selected !== getScope().selected) return;
        const accepted = await act(pending.action, pending.selected, { text: pending.text });
        if (pending !== state) return;
        if (!accepted) { state.busy = false; render(); return; }
        await drafts.write(pending.environment, `${pending.selected}:${pending.action}`, {}); state = null; render();
      } catch (error) { if (pending === state) { state.busy = false; state.error = error.message; render(); } }
    },
    close() { state = null; render(); },
  };
}
