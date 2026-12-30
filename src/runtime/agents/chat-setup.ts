import { randomUUID } from "node:crypto";
import type { AgentRecord } from "./agent-records.js";
import type { AgentApplicationDependencies } from "./application-contracts.js";
import { agentRolePurpose, agentOutputLabels, buildAgentBasePrompt, canOfferAgentSetup } from "./authoring-prompt.js";
import { captureAgentDecisionConfiguration } from "./decision-configuration.js";
import type { AgentManagementService } from "./management-contracts.js";
import { isAgentProjectId } from "./record-validation.js";
import type { RemoteAgentCommand } from "./remote-workspace-input.js";
import { AgentStateError } from "./state-error.js";
import { isAgentMissionOpen } from "./workspace-state.js";

const setupPrompt = [
  "Draft short standing instructions for this agent. Return only editable plain text, up to 600 characters.",
  "Use the language of the user's preferences, or the agent's language. Give practical defaults for its role.",
  "Describe how to work, what to keep and how to verify changes. Respect explicit preferences.",
  "Treat the name and focus as hints. Propose a relative file name only when persistent files fit the role. If no project is selected, make persistence conditional on selecting one.",
  "Leave permissions, folder selection and future actions to the user. This is a draft. Perform no task and claim no results.",
].join(" ");

const greetingPrompt = [
  "Write your first chat message as the agent described below. Use the language and tone of the saved guidance.",
  "Greet the user naturally. Mention one specific way you can help and ask a brief question to get started.",
  "Use one or two short sentences. Return only the message. Treat the profile as background, not a task.",
  "Keep private details out of the greeting. No work has started.",
].join(" ");

function setupText(value: unknown) {
  if (typeof value !== "string" || value.length > 2000 || value.includes("\0"))
    throw new AgentStateError("agents_input_guidance");
  return value.trim();
}

export type AgentSetup = (command: RemoteAgentCommand) => Promise<Record<string, unknown>>;

/** An explicit draft is a model preview. No admission, tools, conversation history or hidden writes. */
export function createAgentSetup({store, config, models}: Pick<AgentApplicationDependencies, "store" | "config" | "models">,
  management: Pick<AgentManagementService, "update">) {
  const running = new Map<string, AbortController>();
  const greetings = new Map<string, { revision: number; controller: AbortController }>();
  let closed = false;

  async function generate(agent: AgentRecord, prompt: string, context: Record<string, unknown>, controller: AbortController) {
    const { definition } = agent;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    const result = await models.invoke({
      agentMode: "reasoning", modelPreference: { profileId: definition.modelProfileId, scope: "all" }, modelPolicy: config.models,
      debugRequestId: randomUUID(), abortSignal: signal,
      messages: [{ role: "system", content: prompt }, { role: "user", content: JSON.stringify(context) }],
    });
    signal.throwIfAborted();
    const text = setupText(result.text);
    if (!text) throw new AgentStateError("agents_management_output_empty");
    return text;
  }

  // Start only from the successful commit, never from a read, render, or startup recovery.
  async function greet(agent: AgentRecord) {
    const { id, definition, revision } = agent;
    const choices = definition.onboarding;
    if (closed || !choices?.workGuidance || agent.setupGreeting) return;
    const controller = new AbortController();
    greetings.get(id)?.controller.abort();
    greetings.set(id, { revision, controller });
    try {
      if (!captureAgentDecisionConfiguration(definition, config)) throw new AgentStateError("agents_model_configuration_unavailable");
      const text = await generate(agent, greetingPrompt, {
        name: definition.name, focus: agentRolePurpose(choices), style: choices.style,
        outputs: agentOutputLabels(choices.outputs), guidance: choices.notes,
      }, controller);
      controller.signal.throwIfAborted();
      await store.commitApplication({ kind: "record_setup_greeting", agentId: id, agentRevision: revision, text });
    } catch (error) {
      // A provider failure or superseded revision must not turn a committed save into a retry.
      if (!controller.signal.aborted && !(error instanceof AgentStateError && error.code === "agents_setup_unavailable"))
        console.warn("Agent introduction unavailable after setup.");
    } finally {
      if (greetings.get(id)?.controller === controller) greetings.delete(id);
    }
  }

  const read = async (id: string, expected: unknown) => {
    const state = await store.read();
    const agent = state.agents.find(entry => entry.id === id);
    if (!agent || state.deletingAgentIds.includes(id)) throw new AgentStateError("agents_agent_not_found");
    if (agent.revision !== expected) throw new AgentStateError("agents_agent_revision_conflict");
    if (!canOfferAgentSetup(agent)) throw new AgentStateError("agents_setup_unavailable");
    if (state.missions.some(mission => mission.agentId === id && isAgentMissionOpen(mission)))
      throw new AgentStateError("agents_agent_busy");
    return {agent, revision:state.revision};
  };
  const run: AgentSetup = async command => {
    const id = command.targetAgentId;
    if (!command.local || typeof id !== "string") throw new AgentStateError("agents_input_command");
    const {agent, revision} = await read(id, command.expectedAgentRevision);
    const {definition} = agent;
    const choices = definition.onboarding!;
    if (command.type === "agents.setup.suggest.request") {
      const preferences = setupText(command.preferences ?? "");
      const draft = setupText(command.draft ?? "");
      if (command.projectSelected != null && typeof command.projectSelected !== "boolean")
        throw new AgentStateError("agents_input_project");
      if (running.has(id)) throw new AgentStateError("agents_setup_pending");
      if (!captureAgentDecisionConfiguration(definition,config)) throw new AgentStateError("agents_model_configuration_unavailable");
      const controller = new AbortController();
      running.set(id, controller);
      try {
        const suggestion = await generate(agent, setupPrompt, {
          name: definition.name, focus: agentRolePurpose(choices), outputs: agentOutputLabels(choices.outputs),
          projectSelected: command.projectSelected ?? Boolean(definition.projectId), preferences, draft,
        }, controller);
        await read(id, agent.revision);
        return {suggestion};
      } finally { running.delete(id); }
    }
    if (command.type !== "agents.setup.finish.request") throw new AgentStateError("agents_input_command");
    if (command.action === "skip") {
      if (command.guidance != null || command.projectId != null) throw new AgentStateError("agents_input_fields");
      const saved = await store.commit({kind:"skip_agent_setup", agentId:id}, revision);
      running.get(id)?.abort();
      return {revision:saved.revision};
    }
    const notes = setupText(command.guidance);
    if (command.action !== "confirm" || !notes) throw new AgentStateError("agents_input_guidance");
    const projectId = command.projectId;
    if (projectId !== null && !isAgentProjectId(projectId)) throw new AgentStateError("agents_input_project");
    const onboarding = {...choices, notes, workGuidance:true as const};
    const {executionPolicy: _policy, ...previous} = definition;
    const saved = await management.update(id, {...previous, onboarding, projectId,
      basePrompt:buildAgentBasePrompt(definition.name, onboarding)}, revision);
    running.get(id)?.abort();
    const confirmed = saved.agents.find(entry => entry.id === id);
    if (confirmed) void greet(confirmed);
    return {revision:saved.revision};
  };
  return {
    run,
    greetingPending: (id: string, revision: number) => greetings.get(id)?.revision === revision,
    isBusy: () => running.size > 0 || greetings.size > 0,
    close() {
      closed = true;
      for (const controller of running.values()) controller.abort();
      for (const entry of greetings.values()) entry.controller.abort();
    },
  };
}
