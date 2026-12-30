import type { ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { createStructuredDecisionEnvelopeSchema, readStructuredDecisionEnvelope, structuredDecisionVariantSchemaPath } from "../model/structured-decision-envelope.js";
import type { AgentState, AgentMission } from "./agent-records.js";
import type { AgentPeerSummary } from "./application-contracts.js";
import { DIRECT_WORK_REASON } from "./direct-work-reply.js";
import { routingTargets } from "./routing-targets.js";
import { AgentStateError } from "./state-error.js";
import { readAgentActionPlan } from "./workspace-validation.js";
import type { AgentActionPlan } from "./workspace-records.js";
import { agentCompletionEvidence } from "./workspace-evidence.js";

export type RouteSelection = { plan:AgentActionPlan; readSessionId?:string; passThrough?:boolean; selectedWork?:string };
type Target = { key:string; description:string };
export type RouteProjection = {
  sessions: readonly (Target & { recallable?: boolean; recallOnly?: true })[];
  peers: readonly Target[];
  canWork: boolean;
  canRespond: boolean;
  canComplete: boolean;
  canClarify: boolean;
  direct: boolean;
};

function option(actions: string[], fields: Record<string, unknown> = {}) {
  const properties = { action: { type:"string", enum:actions }, ...fields };
  return { type:"object", properties, required:Object.keys(properties), additionalProperties:false };
}

export function routeFormat(view: RouteProjection): ModelGatewayJsonSchemaFormat {
  const variants: ReturnType<typeof option>[] = [];
  const bool = { type:"boolean" };
  const report = { publicUpdate:{type:"string",minLength:1,maxLength:360} };
  if (view.canRespond) {
    variants.push(option(["respond"], view.canClarify ? { clarify:bool } : {}));
    if (!view.canClarify) variants.push(option(["exhausted"], {reason:{type:"string",minLength:1,maxLength:1000}}));
    const recall = view.sessions.filter(t=>t.recallable !== false).map(t=>"recall_"+t.key);
    if (recall.length) variants.push(option(recall));
  } else {
    const outcomes = ["wait", "exhausted"];
    if (view.canComplete) outcomes.push("complete");
    if (view.canClarify) outcomes.push("ask_user");
    variants.push(option(outcomes, { reason:{type:"string",minLength:1,maxLength:1000} }));
  }
  if (view.canWork) {
    variants.push(option(["new_session", ...view.sessions.filter(t=>!t.recallOnly).map(t=>"continue_"+t.key)],
      view.direct ? { needsContext:bool, ...report } : report));
    if (view.peers.length) variants.push(option(view.peers.map(t=>"delegate_"+t.key), report));
  }
  return {
    type:"json_schema", name:"persistent_agent_route_v1", strict:true,
    schema:createStructuredDecisionEnvelopeSchema(variants),
    postValidatedSchemaConstraints:variants.flatMap((variant,index) =>
      variant.required.filter(field=>field==="reason" || field==="publicUpdate").map(field=>({
        keyword:"maxLength" as const,
        path:structuredDecisionVariantSchemaPath(index,variants.length)+"/properties/"+field+"/maxLength",
      }))),
  };
}

export function readRouteChoice(text:string, format:ModelGatewayJsonSchemaFormat) {
  const parsed:unknown = JSON.parse(text);
  const proposed = readStructuredDecisionEnvelope(parsed);
  if (!proposed || validateJsonSchemaValue(format.schema, parsed)) throw new AgentStateError("agents_plan_invalid");
  return proposed;
}

/** Keys only have meaning inside this offer. Never resolve them against a later snapshot. */
export function offerAgentRoute(state:AgentState, mission:AgentMission, peers:readonly AgentPeerSummary[],
  direct:boolean, returnedExchangeId?:string) {
  const {agentId,id} = mission;
  const targets = routingTargets(state,agentId,peers);
  const canRespond = !state.attempts.some(a=>a.missionId===id) && !state.mailbox.some(m=>m.missionId===id);
  // After an explicit resume the earlier receipt may predate the new mission revision.
  // Bind only the last result for this mission, never a previous topic or a superseded attempt.
  const work = state.attempts.filter(a=>a.missionId===id && a.agentId===agentId).at(-1);
  const exchange = state.mailbox.filter(m=>m.missionId===id && m.agentId===agentId).at(-1);
  const latest = returnedExchangeId ?? (exchange && (!work || exchange.createdAt >= work.createdAt)
    ? exchange.id : work && !work.userResolved && work.result?.receiptId &&
      state.sessions.some(s=>s.agentId===agentId && s.sessionId===work.request.sessionId) ? work.id : undefined);
  const canComplete = !!latest && agentCompletionEvidence(state,agentId,id,latest);
  const canWork = !mission.limits || (mission.usage.attempts < mission.limits.maxAttempts &&
    mission.usage.consecutiveNoProgress < mission.limits.maxConsecutiveNoProgress);
  const canClarify = !mission.limits || mission.usage.clarificationRounds < mission.limits.maxClarificationRounds;
  const saved = new Map<string,string[]>();
  for (const attempt of state.attempts) {
    if (attempt.agentId !== agentId || attempt.status !== "settled" || attempt.userResolved ||
        !attempt.result?.usage || attempt.result.status==="cancelled" || !attempt.result.output?.trim()) continue;
    const sessionId = attempt.request.sessionId;
    saved.set(sessionId, [...(saved.get(sessionId) ?? []).slice(-5), attempt.id]);
  }
  const view: RouteProjection = {
    sessions:targets.sessions.filter(t => !t.recallOnly || (canRespond && saved.has(t.sessionId)))
      .map(({key,description,sessionId,recallOnly})=>({key,description,recallable:saved.has(sessionId),...(recallOnly && {recallOnly})})),
    peers:canWork && canClarify ? targets.peers.map(({key,description})=>({key,description})) : [],
    canWork, canRespond, canComplete, direct:direct && canRespond,
    canClarify,
  };
  const format = routeFormat(view);
  function resolve(text:string): RouteSelection {
    const selected = readRouteChoice(text,format);
    const action = selected.action;
    const empty = { sessionId:null, recipientAgentId:null, evidenceIds:[], metCriteriaIds:[] };
    if (action==="respond") {
      return {plan:readAgentActionPlan({...empty,action:selected.clarify ? "ask_user" : "answer_user",
        reason:selected.clarify ? "Clarify the requested outcome." : "Reply in the Agent conversation."})};
    }
    const recall = targets.sessions.find(t=>action==="recall_"+t.key);
    if (recall) {
      const evidenceIds = saved.get(recall.sessionId);
      if (!evidenceIds) throw new AgentStateError("agents_plan_invalid");
      return {readSessionId:recall.sessionId, plan:readAgentActionPlan({...empty,action:"answer_user",
        reason:"Use the saved results for this topic. For a recap, cover all relevant entries in evidence, including earlier findings.",evidenceIds})};
    }
    const session = targets.sessions.find(t=>!t.recallOnly && action==="continue_"+t.key);
    if (action==="new_session" || session) {
      const passThrough = view.direct && selected.needsContext===false;
      return {passThrough,selectedWork:session?.description,plan:readAgentActionPlan({...empty,action:session ? "continue_session" : "start_session",
        sessionId:session?.sessionId ?? null, publicUpdate:selected.publicUpdate,
        reason:passThrough ? DIRECT_WORK_REASON : "Prepare the assignment with the necessary context."})};
    }
    const peer = targets.peers.find(t=>action==="delegate_"+t.key);
    if (peer) return {plan:readAgentActionPlan({...empty,action:"delegate_agent",recipientAgentId:peer.agentId,
      reason:"Assign the requested work to the selected Agent.",publicUpdate:selected.publicUpdate})};
    const complete = action==="complete";
    return {plan:readAgentActionPlan({...empty,action,reason:selected.reason,
      evidenceIds:complete ? [latest] : [],metCriteriaIds:complete ? mission.successCriteria.map(c=>c.id) : []})};
  }
  return {view,format,resolve};
}
