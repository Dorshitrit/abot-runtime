import { DEFAULT_REQUEST_EXECUTION_POLICY_ID } from "../../runtime/config/model-execution-policy.js";
import { setupConfigMap, type RuntimeSetupDraft } from "./runtime-setup-draft.js";
import { RuntimeSetupError, type RuntimeSetupInput } from "./runtime-setup-input.js";

type SetupExecutionSource = Readonly<{
  saved?: RuntimeSetupDraft["modelConfig"];
  recovery?: RuntimeSetupDraft;
  configPath?: string;
}>;

/** Preview and save can only recover a denial at the receipt's original target. */
export function recoveryDeniesTablesAccess(
  recovery: RuntimeSetupDraft | undefined,
  configPath: string | undefined,
): boolean {
  if (!recovery || recovery.configPath !== configPath) return false;
  return setupConfigMap(recovery.modelConfig.execution).tables === "disabled";
}

function priorSetupExecution(source: SetupExecutionSource): Record<string, unknown> {
  if (source.saved) return setupConfigMap(source.saved.execution);
  if (recoveryDeniesTablesAccess(source.recovery, source.configPath)) return { tables: "disabled" };
  return {};
}

/** Change only the wizard-owned profile. Environment access is a separate grant. */
export function applyRuntimeSetupExecution(
  model: Record<string, unknown>,
  input: RuntimeSetupInput,
  source: SetupExecutionSource,
): void {
  const previous = priorSetupExecution(source);
  const sameProvider = source.saved?.provider === input.provider;
  const keepRoute = sameProvider && input.executionPolicy === undefined;
  const execution = { ...(keepRoute ? previous : setupConfigMap(model.execution)) };
  const keepTables = sameProvider || previous.tables === "disabled";
  if (keepTables && previous.tables !== undefined) execution.tables = previous.tables;
  const route = execution.policy ?? DEFAULT_REQUEST_EXECUTION_POLICY_ID;
  if (input.tablesAccess === "enabled" && route !== "supervisor-worker-v1")
    throw new RuntimeSetupError("invalid_setup_tables_access", "Execution Agent follows Agent access in Tables. Choose default or disabled.");
  if (input.tablesAccess === "default") delete execution.tables;
  else if (input.tablesAccess !== undefined) execution.tables = input.tablesAccess;
  if (Object.keys(execution).length) model.execution = execution;
  else delete model.execution;
}
