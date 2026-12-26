const COMPLETE_COMMAND_INSTRUCTION =
  "Include all logic and close every quote, delimiter and here-document. Never truncate code. For a saved script, use its confirmed path and a short invocation.";

export const CAPABILITY_COMMAND_CONTROLS_INSTRUCTION =
  "For command controls, fit the whole selected operation into one valid command within the length limit. " +
  COMPLETE_COMMAND_INSTRUCTION +
  " Keep the selected capability and objective. The previous step owns tool choice and prerequisite file creation.";

export const WORKER_OPERATION_CONTROLS_INSTRUCTION =
  "Group related work when it fits the response and tool limits. Otherwise choose a complete step that fits. Worker can continue from the result. Never split an action that must run as one. For command controls, write one valid command. " +
  COMPLETE_COMMAND_INSTRUCTION +
  " Leave tool choice and prerequisite file creation to the selection step.";

export const CAPABILITY_ANALYSIS_RESULT_INSTRUCTION =
  "For parsing or analysis, check what parsed and how much the results cover. A failed extraction cannot show zero matches. Report gaps before claiming completion. Limit conclusions to your task and evidence.";

export const CAPABILITY_ANALYSIS_CONTROLS_INSTRUCTION =
  "When parsing or analyzing data, keep the selected operation and scope. Make the result report parsed-record counts, coverage and unresolved parsing errors. Failed extraction proves neither zero matches nor agreement nor successful verification.";
