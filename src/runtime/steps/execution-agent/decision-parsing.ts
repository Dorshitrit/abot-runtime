import { bindLocalSearch } from "./local-search.js";
import {
  parseDirectResponse,
  parseDirectResponseMemoryCandidates,
} from "./direct-response-contract.js";
import { hasDuplicateJsonObjectMembers } from "../../model/json-object-members.js";
import { readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import { parseDecisionWithInteraction } from "./interaction-decision.js";
import { parseDecisionWithWorkPlan } from "./work-plan-decision-parsing.js";
import { readRepairBatch } from "./decision-repair-batch.js";
import {
  isMemoryRecallDecisionRecord,
  parseMemoryRecallDecision,
} from "../memory-recall-decision.js";
import {
  EXECUTION_AGENT_ACKNOWLEDGEMENT_MAX_LENGTH,
  EXECUTION_AGENT_TITLE_MAX_LENGTH,
  EXECUTION_AGENT_AUDIT_CRITERION_COUNT_MAX,
  EXECUTION_AGENT_AUDIT_CRITERION_ID_MAX_LENGTH,
  EXECUTION_AGENT_RESPONSE_MAX_LENGTH,
  type ExecutionAgentDecision,
  type ExecutionAgentDecisionContractOptions,
  type ExecutionAgentDecisionParseResult,
  type ExecutionAgentDecisionValidationIssue,
} from "./contracts.js";
import { prepareExecutionAgentDecisionContract } from "./format.js";
import { TOOL_QUERY_MAX_LENGTH } from "../../orchestration/capability-adapters/tool-search.js";
import { bindSkillRead } from "./skill-reading.js";
import { runNoteProperties } from "./run-notes.js";
import { bindReferenceAction } from "./reference-action.js";
import {
  READ_RESULT_LINES_ACTION, SEARCH_RESULT_TEXT_ACTION, parseResultLookupDecision, resultSelection,
} from "./result-range-contract.js";
import {
  buildCapabilitySelectionRepairReference,
  checkCapabilityDecisionKeys,
  parseCapabilityBatch,
  parseCapabilityInvocation,
  parseWorkingDirectory,
} from "./capability-decision-parsing.js";
import {
  parsePresentation,
  presentationKeys,
  validateObjective,
  parseBoundedTextArray,
  validateBoundedText,
  readAction,
  exactKeys,
  rejectEnvelope,
  issue,
  asRecord,
  deepFreeze,
} from "./decision-validation.js";

export function parseExecutionAgentDecisionOutput(
  text: string,
  options: ExecutionAgentDecisionContractOptions = {},
  schemaRepair = false,
): ExecutionAgentDecisionParseResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.trim()) as unknown;
  } catch {
    return rejectEnvelope([
      issue(
        "execution_agent_output_not_json",
        "decision",
        "Expected one JSON object.",
      ),
    ]);
  }
  if (!asRecord(decoded)) {
    return rejectEnvelope([
      issue(
        "execution_agent_output_not_object",
        "decision",
        "Expected one JSON object.",
      ),
    ]);
  }
  const record = readStructuredDecisionEnvelope(decoded);
  if (!record) {
    return rejectEnvelope([
      issue(
        "execution_agent_output_envelope_invalid",
        "decision",
        "Expected exactly one decision object inside the canonical envelope.",
      ),
    ]);
  }

  // A duplicate ending in null must not erase a constraint.
  const selectsCapability = record.action === "invoke_capability" || record.action === "invoke_capabilities";
  if (selectsCapability && hasDuplicateJsonObjectMembers(text)) {
    return rejectEnvelope([issue("execution_agent_wire_json_invalid", "decision", "Each field must occur only once.")]);
  }
  return parseExecutionAgentDecisionRecord(schemaRepair ? readRepairBatch(record) : record, options);
}

// Carry original values through the wrappers. Re-encoding would turn overflowing numbers into null.
export function parseExecutionAgentDecisionRecord(
  record: Record<string, unknown>,
  options: ExecutionAgentDecisionContractOptions,
): ExecutionAgentDecisionParseResult {
  return parseDecisionWithWorkPlan(record, options, (action, contract) =>
    parseDecisionWithInteraction(action, contract, parseExecutionAgentActionOutput));
}

function parseExecutionAgentActionOutput(
  record: Record<string, unknown>,
  options: ExecutionAgentDecisionContractOptions,
): ExecutionAgentDecisionParseResult {
  const contract = prepareExecutionAgentDecisionContract(options);
  if (isMemoryRecallDecisionRecord(record)) {
    return parseMemoryRecallDecision(record, {
      allowMemoryRecall: contract.allowMemoryRecall,
      includeAcknowledgement: contract.includeAcknowledgement,
      includeTitle: contract.includeTitle,
      acknowledgementMaxLength: EXECUTION_AGENT_ACKNOWLEDGEMENT_MAX_LENGTH,
      titleMaxLength: EXECUTION_AGENT_TITLE_MAX_LENGTH,
    });
  }

  const issues: ExecutionAgentDecisionValidationIssue[] = [];
  const selectedAction = readAction(record.action);
  const direct = options.referenceAction;
  const selectsReference = direct !== undefined && record.action === direct.name;
  if (!selectedAction && !selectsReference) {
    issues.push(
      issue(
        "execution_agent_action_invalid",
        "decision.action",
        "Choose an action offered in the current decision schema.",
      ),
    );
  }
  const presentation = parsePresentation(record, contract, issues);
  let decision: ExecutionAgentDecision | undefined;

  if (selectsReference) {
    const bound = bindReferenceAction(direct, record, presentationKeys(contract), issues);
    if (bound) decision = { action: "invoke_capability", ...bound, ...presentation };
  } else if (selectedAction === "search_local_data") {
    exactKeys(record, ["action", "query", ...(contract.includeWorkingDirectory ? ["workingDirectory"] : []),
      ...presentationKeys(contract)], issues, "decision");
    const invocations = bindLocalSearch(options.localSearch, record.query, contract.maxBatchCapabilityExecutions, issues);
    const workingDirectory = parseWorkingDirectory(record, contract, issues);
    if (invocations) decision = {
      action: "invoke_capabilities", invocations, ...(workingDirectory ? { workingDirectory } : {}), ...presentation,
    };
  } else if (selectedAction === "read_skills") {
    exactKeys(record, ["action", "names", ...presentationKeys(contract)], issues, "decision");
    const read = bindSkillRead(options.skillRead, record.names);
    if (read) decision = { action: "invoke_capability", ...read, ...presentation };
    else issues.push(issue("execution_agent_skill_selection_invalid", "decision.names",
      "Choose distinct full names from the current Available Skills, covering at most eight documents."));
  } else if (selectedAction === "search_tools") {
    if (!options.allowToolSearch) {
      issues.push(issue("execution_agent_tool_search_unavailable", "decision.action", "Tool search is unavailable in this decision."));
    }
    const hasTarget = options.searchTargetDescription && Object.hasOwn(record, "target");
    exactKeys(record, ["action", "query", ...(hasTarget ? ["target"] : []), ...presentationKeys(contract)], issues, "decision");
    const query = validateBoundedText({
      value: record.query, maximumLength: TOOL_QUERY_MAX_LENGTH, label: "Tool search query",
      code: "execution_agent_tool_query_invalid", path: "decision.query", issues,
    });
    const target = hasTarget && record.target !== null ? validateBoundedText({
      value: record.target, maximumLength: TOOL_QUERY_MAX_LENGTH, label: "Tool target",
      code: "execution_agent_tool_query_invalid", path: "decision.target", issues,
    }) : undefined;
    if (query) decision = { action: "search_tools", query, ...(target ? { target } : {}), ...presentation };
  } else if (selectedAction === "respond") {
    const response = parseDirectResponse(record, options.directResponseMaxLength, issues);
    const memoryCandidates = response !== undefined
      ? parseDirectResponseMemoryCandidates(record, options.directResponseMemoryAuthoring)
      : undefined;
    exactKeys(
      record,
      [
        "action",
        ...(response !== undefined ? ["response"] : []),
        ...(memoryCandidates !== undefined ? ["memoryCandidates"] : []),
        ...(memoryCandidates && options.directResponseMemoryAuthoring?.context?.chatChangeRefs?.length ? ["memoryChange"] : []),
        ...presentationKeys(contract),
      ],
      issues,
      "decision",
    );
    if (!contract.allowRespond) {
      issues.push(
        issue(
          "execution_agent_response_not_allowed",
          "decision.action",
          "respond is not available until the canonical completion gate is open.",
        ),
      );
    }
    decision = {
      action: "respond",
      ...(response !== undefined ? { response } : {}),
      ...(memoryCandidates !== undefined ? { memoryCandidates } : {}),
      ...presentation,
    };
  } else if (selectedAction === "blocked") {
    exactKeys(
      record,
      ["action", "response", ...presentationKeys(contract)],
      issues,
      "decision",
    );
    const response = validateBoundedText({
      value: record.response,
      maximumLength: EXECUTION_AGENT_RESPONSE_MAX_LENGTH,
      code: "execution_agent_response_invalid",
      path: "decision.response",
      label: "Response",
      issues,
    });
    if (response !== undefined) {
      decision = {
        action: "blocked",
        response,
        ...presentation,
      };
    }
  } else if (selectedAction === "invoke_capability") {
    const invocation = parseCapabilityInvocation({
      value: record,
      path: "decision",
      capabilities: contract.capabilities,
      eligibleControlsEvidenceExecutionIds:
        contract.eligibleControlsEvidenceExecutionIds,
      includesAction: true,
      issues,
    });
    const expectedKeys = [
      ...invocation.expectedKeys,
      ...(contract.includeWorkingDirectory ? ["workingDirectory"] : []),
      ...presentationKeys(contract),
    ];
    checkCapabilityDecisionKeys(record, expectedKeys, issues, "decision", contract.capabilities);
    const workingDirectory = parseWorkingDirectory(record, contract, issues);
    if (issues.length) {
      const repairReference = buildCapabilitySelectionRepairReference(record, expectedKeys, invocation.value, issues);
      return { ok: false, stage: "domain_parser", issues: Object.freeze(issues), ...(repairReference && { repairReference }) };
    }
    if (invocation.value) {
      decision = {
        action: "invoke_capability",
        ...invocation.value,
        ...(workingDirectory ? { workingDirectory } : {}),
        ...presentation,
      };
    }
  } else if (selectedAction === "invoke_capabilities") {
    checkCapabilityDecisionKeys(
      record,
      [
        "action",
        "invocations",
        ...(contract.includeWorkingDirectory ? ["workingDirectory"] : []),
        ...presentationKeys(contract),
      ],
      issues,
      "decision", contract.capabilities, contract.maxBatchCapabilityExecutions,
    );
    const invocations = parseCapabilityBatch(
      record.invocations,
      contract,
      issues,
    );
    const workingDirectory = parseWorkingDirectory(record, contract, issues);
    if (invocations) {
      decision = {
        action: "invoke_capabilities",
        invocations,
        ...(workingDirectory ? { workingDirectory } : {}),
        ...presentation,
      };
    }
  } else if (selectedAction === "run_notes") {
    exactKeys(record, ["action", "mode", "text", ...presentationKeys(contract)], issues, "decision");
    const text = validateBoundedText({ value: record.text, maximumLength: runNoteProperties.text.maxLength,
      code: "invalid_run_note", path: "decision.text", label: "Run note or query", issues });
    if (!options.allowRunNotes || (record.mode !== "save" && record.mode !== "search")) {
      issues.push(issue("invalid_run_note", "decision.mode", "Use an offered run_notes mode."));
    } else if (text) decision = { action: "run_notes", mode: record.mode, text, ...presentation };
  } else if (selectedAction === READ_RESULT_LINES_ACTION || selectedAction === SEARCH_RESULT_TEXT_ACTION) {
    const lookup = parseResultLookupDecision(selectedAction, record, contract.allowResultRange, presentationKeys(contract), issues);
    if (lookup && options.replayedResultSelection === JSON.stringify(resultSelection(lookup))) {
      issues.push(issue("execution_result_lookup_repeated", "decision",
        "This exact selection was already delivered twice. Use the available evidence, nextStartLine if present, or a different selection."));
    }
    if (lookup) decision = { ...lookup, ...presentation };
  } else if (selectedAction === "invoke_planner") {
    exactKeys(
      record,
      ["action", "objective", ...presentationKeys(contract)],
      issues,
      "decision",
    );
    if (!contract.allowPlanner) {
      issues.push(
        issue(
          "execution_agent_planner_not_allowed",
          "decision.action",
          "Planner invocation is not available for this decision.",
        ),
      );
    }
    const objective = validateObjective(record.objective, issues);
    if (objective !== undefined) {
      decision = {
        action: "invoke_planner",
        objective,
        ...presentation,
      };
    }
  } else if (selectedAction === "invoke_auditor") {
    exactKeys(
      record,
      ["action", "criterionIds", ...presentationKeys(contract)],
      issues,
      "decision",
    );
    if (
      !contract.allowAuditor ||
      contract.availableAuditCriterionIds.length === 0
    ) {
      issues.push(
        issue(
          "execution_agent_auditor_not_allowed",
          "decision.action",
          "Auditor invocation is not available for this decision.",
        ),
      );
    }
    const criterionIds = parseBoundedTextArray({
      value: record.criterionIds,
      path: "decision.criterionIds",
      code: "execution_agent_audit_criteria_invalid",
      label: "Audit criterion ids",
      itemMaximumLength: EXECUTION_AGENT_AUDIT_CRITERION_ID_MAX_LENGTH,
      maximumItems: EXECUTION_AGENT_AUDIT_CRITERION_COUNT_MAX,
      issues,
    });
    if (
      criterionIds?.some(
        (criterionId) =>
          !contract.availableAuditCriterionIds.includes(criterionId),
      )
    ) {
      issues.push(
        issue(
          "execution_agent_audit_criteria_unavailable",
          "decision.criterionIds",
          "criterionIds must identify unresolved semantic criteria offered by the runtime.",
        ),
      );
    }
    if (criterionIds) {
      decision = {
        action: "invoke_auditor",
        criterionIds,
        ...presentation,
      };
    }
  }

  if (issues.length > 0 || !decision) {
    return {
      ok: false,
      stage: "domain_parser",
      issues: Object.freeze(issues),
    };
  }
  return {
    ok: true,
    decision: deepFreeze(structuredClone(decision)),
  };
}
