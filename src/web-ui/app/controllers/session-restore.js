import { createProjectRestoreDialog } from "../components/project-restore-dialog.js";
import { createProjectRestoreController } from "./project-restore-controller.js";

/** Chat and Agents use the same preview and confirmation flow with distinct session owners. */
export function createSessionRestore({ host, documentRoot, client, getScope, isWorkFolder, getCaptureFailure = () => false, onApplied }) {
  const dialog = createProjectRestoreDialog({ host, documentRoot, isWorkFolder, actions: {
    close: () => controller.close(), choosePoint: id => controller.choosePoint(id),
    toggleFile: (id, checked) => controller.toggleFile(id, checked),
    preview: () => controller.preview(), confirm: () => controller.confirm(),
  } });
  const controller = createProjectRestoreController({ client, getScope, render: dialog.render, getCaptureFailure, onApplied });
  return controller;
}
