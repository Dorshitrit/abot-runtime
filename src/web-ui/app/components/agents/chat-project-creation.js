import { createProjectsController } from "../../controllers/projects-controller.js";
import { createProjectCreation } from "../project-creation.js";

let nextForm = 0;

// This form owns its events. In particular, a project submit must never submit the chat composer.
export function openChatProjectCreation({ client, root, environment, isCurrent, finish }) {
  root.innerHTML = '<div data-setup-create></div>';
  root.scrollTop = 0;
  const host = root.querySelector("[data-setup-create]");
  const current = () => isCurrent() && root.contains(host);
  let view;
  const controller = createProjectsController({
    client, getEnvironmentId: () => environment, isRuntimeReady: current,
    onChange: ({ draft }) => { if (current() && draft) view.render(draft); },
    onProjectCreated: project => { if (current()) finish(project); },
    notify() { /* The shared form displays errors inline. */ },
  });

  function cancel() {
    if (!current() || controller.snapshot().draft?.saving) return;
    controller.closeCreate();
    finish();
  }

  host.addEventListener("submit", event => event.stopPropagation());
  host.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  });
  view = createProjectCreation({
    root: host, actions: { ...controller, closeCreate: cancel },
    idPrefix: "agent-setup-" + (++nextForm) + "-",
    description: "Choose a folder to share across this agent’s sessions. The project stays in Projects even if you skip setup.",
  });
  controller.openCreate();
  host.querySelector('input[name="name"]')?.focus();
}
