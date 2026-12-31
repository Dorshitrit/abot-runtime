import { canonicalConfigFilePath } from "../../runtime/adapters/config-file-transaction.js";
import type { InspectedRuntimeConfigFile } from "../../runtime/config/loader.js";
import {
  isCurrentRuntimeSetupDraft,
  readRuntimeSetupDraft,
  type RuntimeSetupDraft,
} from "./runtime-setup-draft.js";
import { recoveryDeniesTablesAccess } from "./runtime-setup-execution.js";
import { MalformedRuntimeSetupReceiptError } from "./runtime-setup-receipt-file.js";

export async function inspectRuntimeSetupDraft(
  source: InspectedRuntimeConfigFile,
): Promise<{
  draft?: RuntimeSetupDraft;
  recoveryDraft?: RuntimeSetupDraft;
  recoveringDraft: boolean;
}> {
  let draft: RuntimeSetupDraft | undefined;
  try {
    draft = await readRuntimeSetupDraft(source.path);
  } catch (error) {
    if (!(error instanceof MalformedRuntimeSetupReceiptError)) throw error;
    return { recoveringDraft: true };
  }
  if (!draft) return { recoveringDraft: false };
  if (await isCurrentRuntimeSetupDraft(source, draft))
    return { draft, recoveringDraft: false };
  return { recoveryDraft: draft, recoveringDraft: true };
}

/** Never expose an old receipt as an editable connection or copy its model into setup. */
export async function runtimeSetupDraftStatus(
  source: InspectedRuntimeConfigFile,
  recoveryTarget: string | undefined,
): Promise<{
  editableConnection?: { revision: string };
  recoveryTablesAccess?: "disabled";
}> {
  try {
    const { draft, recoveryDraft } = await inspectRuntimeSetupDraft(source);
    if (draft) return { editableConnection: { revision: draft.revision } };
    if (!recoveryTarget || !recoveryDraft) return {};
    const target = await canonicalConfigFilePath(recoveryTarget);
    if (recoveryDeniesTablesAccess(recoveryDraft, target)) return { recoveryTablesAccess: "disabled" };
    return {};
  } catch {
    // Unreadable receipts never confer edit rights. Save still checks them strictly.
    return {};
  }
}
