import { isToolPermissionMode } from "../../capabilities/tool-permission-mode.js";
import { SPARK_SESSION_ID } from "../../sessions/spark-session.js";
import type { ServerResponse } from "node:http";
import type WebSocket from "ws";
import { outputStopReasonFields } from "../../shared/completion-disposition.js";
import { sessionReferenceFields } from "../../shared/session-references.js";
import { isAutomationSessionLockedError } from "../../sessions/automation-session-origin.js";

import type { RunRequestMessage } from "../../runtime/request/contracts.js";
import { validateCommandRequest } from "../../runtime/commands/run.js";
import { RuntimeCommandInputError } from "../../runtime/commands/catalog.js";
import { appendRequestReplayEvent } from "../../shared/request-event-snapshots.js";
import type { SchedulerRun } from "../../runtime/scheduler/contracts.js";
import type { RuntimeRequestOptions } from "../../runtime/composition.js";
import {
  createRequestSteeringInbox,
  type RequestSteeringInbox,
} from "../../runtime/request/request-steering.js";
import type {
  ActiveRequest,
  JsonObject,
  RuntimeEnvironment,
} from "./contracts.js";
import { getNumber, getString, sendJson } from "./http.js";
import { RealtimeClientHub } from "./realtime-hub.js";
import { PendingToolApprovals } from "./pending-tool-approvals.js";
import { createWorkspaceChangeNotifier } from "./workspace-notifications.js";
import type { LocalPendingToolApproval } from "../../runtime/local-host/request-approval-contracts.js";
import { attachApprovalRequest } from "./approval-request-attachment.js";
import { RequestAdmissionResponse } from "./request-admission-response.js";
import { RequestActivity } from "./request-activity.js";
import {
  publicSparkChatAdmissionFailure,
  resolveSparkChatRequest,
} from "./spark-chat-admission.js";
import {
  traceWebProjection,
  webSteerRoute,
  WebSteerObservation,
} from "./request-control-observation.js";

function createRequestId(): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `web-${Date.now()}-${random}`;
}

function sessionOpening() {
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => { finish = resolve; });
  return { ready, finish };
}

export class LocalRequestExecution {
  private readonly activeRequests = new Map<string, ActiveRequest & { opening?: ReturnType<typeof sessionOpening> }>();
  private readonly activity = new RequestActivity();
  readonly toolApprovals: PendingToolApprovals;

  constructor(private readonly realtime: RealtimeClientHub) {
    const notify = createWorkspaceChangeNotifier(realtime);
    this.toolApprovals = new PendingToolApprovals(
      (requestId) => this.activeRequests.get(requestId),
      (requestId) => {
        const active = this.activeRequests.get(requestId);
        if (!active) return;
        notify(active.environmentId, ["approvals"]);
      },
    );
  }

  scheduledRequestOptions(run: SchedulerRun): RuntimeRequestOptions {
    const requestSteering = createRequestSteeringInbox({
      requestId: run.requestId,
      diagnostics: { origin: "web_projection" },
    });
    this.activeRequests.set(run.requestId, {
      requestId: run.requestId,
      sessionId: run.sessionId,
      environmentId: run.environmentId,
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      lastEventName: "request.started",
      events: [],
      finalState: null,
      requestSteering,
    });
    traceWebProjection(
      "projection.opened",
      run.requestId,
      this.activeRequests.get(run.requestId),
      "schedule",
    );
    return {
      toolApprovalController: this.toolApprovals,
      requestSteering,
    };
  }

  publishScheduled(payload: JsonObject): void {
    const isTerminal =
      payload.type === "completed" || payload.type === "failed";
    const outbound =
      isTerminal && payload.requestOrigin !== "approval"
        ? { ...payload, requestOrigin: "schedule" }
        : payload;
    if (payload.sessionDeleted !== true) this.publish(outbound);
    else this.activity.observe(outbound, this.activeRequests.get(getString(payload.requestId)));
    if (isTerminal) {
      const requestId = getString(payload.requestId);
      const active = this.activeRequests.get(requestId);
      const removed = this.activeRequests.delete(requestId);
      this.activity.release(active);
      traceWebProjection(
        "projection.removed",
        requestId,
        active,
        "published_terminal",
        removed,
      );
    }
  }

  async start(
    res: ServerResponse,
    body: JsonObject,
    environmentId: string,
    environment: RuntimeEnvironment,
  ): Promise<void> {
    const text = getString(body.text).trim();
    const sessionId = getString(body.sessionId).trim();
    if ((!text && body.command === undefined) || !sessionId) {
      sendJson(res, 400, {
        ok: false,
        error: !sessionId ? "sessionId_required" : "text_required",
      });
      return;
    }
    try {
      await environment.services.sessions.assertInteractiveSession?.(sessionId);
    } catch (error) {
      if (!isAutomationSessionLockedError(error)) throw error;
      sendJson(res, 409, { ok: false, error: "automation_session_locked" });
      return;
    }
    const requestId = createRequestId();
    try {
      body = await resolveSparkChatRequest(environment, sessionId, body);
    } catch (error) {
      sendJson(res, 409, {
        ok: false,
        ...publicSparkChatAdmissionFailure(error),
      });
      return;
    }
    const requestSteering = createRequestSteeringInbox({
      requestId,
      diagnostics: { origin: "web_projection" },
    });
    const initializeSessionPermission = body.initializeSessionPermission === true && sessionId !== SPARK_SESSION_ID;
    if (initializeSessionPermission && !isToolPermissionMode(body.toolPermissionMode)) {
      sendJson(res, 400, { ok: false, error: "invalid_tool_permission_mode" });
      return;
    }
    const request: RunRequestMessage = {
      type: "run_request",
      requestId,
      sessionId,
      text,
      agentMode: body.agentMode,
      modelPreference: body.modelPreference,
      reasoningPreference: body.reasoningPreference,
      toolPermissionMode: body.toolPermissionMode,
      ...(initializeSessionPermission ? { initializeSessionPermission } : {}),
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
      ...(body.command !== undefined ? { command: body.command } : {}),
    };
    try {
      if (request.command !== undefined) validateCommandRequest(request);
    } catch (error) {
      if (!(error instanceof RuntimeCommandInputError)) throw error;
      sendJson(res, 400, { ok: false, error: error.code });
      return;
    }
    // A chat can be admitted before its session exists. Commands already
    // persist their session before admission. Keep the HTTP acknowledgement fast.
    const opening = initializeSessionPermission && request.command === undefined ? sessionOpening() : undefined;
    this.activeRequests.set(requestId, {
      opening,
      requestId,
      sessionId,
      environmentId,
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      lastEventName: "request.started",
      events: [],
      finalState: null,
      requestSteering,
    });
    traceWebProjection(
      "projection.opened",
      requestId,
      this.activeRequests.get(requestId),
      "ordinary",
    );
    const admission = new RequestAdmissionResponse();
    void this.run(
      environment,
      request,
      environmentId,
      sessionId,
      requestSteering,
      admission.accept,
    )
      .then(admission.accept)
      .catch((error) => {
        if (admission.rejectAdmission(error)) return;
        admission.accept();
        this.publish({
          type: "failed",
          requestId,
          sessionId,
          environment: environmentId,
          error: error instanceof Error ? error.message : String(error),
          ...(request.command !== undefined ? { requestKind: "command", command: request.command, name: "command.failed" } : {}),
        });
      })
      .finally(() => {
        // Also release a waiting edit if creation failed. The normal setter
        // will report a missing session and cannot materialize a draft.
        opening?.finish();
        const active = this.activeRequests.get(requestId);
        const removed = this.activeRequests.delete(requestId);
        this.activity.release(active);
        traceWebProjection(
          "projection.removed",
          requestId,
          active,
          "run_handle_settled",
          removed,
        );
      });
    const failure = await admission.result;
    if (failure) {
      sendJson(res, 409, failure);
      return;
    }
    sendJson(res, 200, { ok: true, requestId, sessionId });
  }

  pendingSessionCreation(environmentId: string, sessionId: string): Promise<void> | undefined {
    for (const active of this.activeRequests.values()) {
      if (active.opening && active.environmentId === environmentId && active.sessionId === sessionId)
        return active.opening.ready;
    }
  }

  activeReplay(
    requestId: string,
    afterSeq: number,
    scope?: { environmentId: string; sessionId?: string },
  ) {
    const active = this.activeRequests.get(requestId);
    if (!active) return undefined;
    if (scope && active.environmentId !== scope.environmentId) return undefined;
    if (scope?.sessionId && active.sessionId !== scope.sessionId) return undefined;
    return {
      ok: true,
      requestId: active.requestId,
      sessionId: active.sessionId,
      events: active.events.filter(
        (event) => getNumber(event.eventSequence) > afterSeq,
      ),
      finalState: active.finalState,
    };
  }

  activeReplayForSession(
    requestId: string,
    sessionId: string,
    environmentId: string,
  ): readonly JsonObject[] | undefined {
    const active = this.activeRequests.get(requestId);
    if (!active || active.sessionId !== sessionId) return undefined;
    if (active.environmentId !== environmentId) return undefined;
    return active.events;
  }

  healthDetails(): JsonObject[] {
    return [...this.activeRequests.values()].map((request) => ({
      requestId: request.requestId,
      sessionId: request.sessionId,
      environment: request.environmentId,
      startedAt: request.startedAt,
      lastEventAt: request.lastEventAt,
      lastEventName: request.lastEventName,
      idleMs: Date.now() - request.lastEventAt,
    }));
  }

  activityDetails(): JsonObject[] {
    return this.activity.details(this.healthDetails());
  }

  async handleSteer(
    message: JsonObject,
    resolveEnvironment: (id: string) => RuntimeEnvironment,
  ): Promise<JsonObject> {
    const requestId = getString(message.requestId).trim();
    const steerId = getString(message.steerId).trim();
    const text = getString(message.text).trim();
    const active = requestId ? this.activeRequests.get(requestId) : undefined;
    const observation = new WebSteerObservation(
      requestId,
      steerId,
      getString(message.environment),
      text.length,
      active,
      () => this.activeRequests.get(requestId),
    );
    try {
      if (active) {
        observation.selectRoute("interactive_session_check");
        const sessions = resolveEnvironment(active.environmentId).services
          .sessions;
        await sessions.assertInteractiveSession?.(active.sessionId);
      }
      observation.selectRoute("environment_resolution");
      // Saved approval waits retire the Web view; their resumed owner remains
      // authoritative. Never infer inactivity from a missing local projection.
      const steeringEnvironmentId =
        active?.environmentId ?? getString(message.environment).trim();
      const hasSteeringEnvironment = steeringEnvironmentId.length > 0;
      const steer = hasSteeringEnvironment
        ? resolveEnvironment(steeringEnvironmentId).requests.steer
        : undefined;
      observation.selectRoute(webSteerRoute(active, steer));
      const result =
        (steer
          ? await steer(requestId, { steerId, text })
          : active?.requestSteering.append({ steerId, text })) ??
        ({ ok: false, reason: "request_not_active" } as const);
      const acknowledgement = result.ok
        ? {
            type: "steer_ack",
            requestId,
            steerId,
            accepted: true,
            acceptedSequence: result.update.sequence,
          }
        : {
            type: "steer_ack",
            requestId,
            steerId,
            accepted: false,
            reason: result.reason,
          };
      observation.result(acknowledgement);
      return acknowledgement;
    } catch (error) {
      if (isAutomationSessionLockedError(error)) {
        const acknowledgement = {
          type: "steer_ack",
          requestId,
          steerId,
          accepted: false,
          reason: "automation_session_locked",
        };
        observation.result(acknowledgement);
        return acknowledgement;
      }
      observation.failed(error);
      throw error;
    }
  }

  resolveToolApproval(message: JsonObject): void {
    this.toolApprovals.resolveRealtime(message);
  }

  attachToolApproval(
    environmentId: string,
    environment: RuntimeEnvironment,
    pending: LocalPendingToolApproval,
    events: readonly JsonObject[],
  ): Promise<void> {
    return attachApprovalRequest({
      onRelease: (request) => this.activity.release(request),
      environmentId,
      environment,
      pending,
      events,
      activeRequests: this.activeRequests,
      toolApprovals: this.toolApprovals,
      publish: (data) =>
        this.publishRaw(data, { environmentId, sessionId: pending.sessionId }),
    });
  }

  private async run(
    environment: RuntimeEnvironment,
    request: RunRequestMessage,
    environmentId: string,
    sessionId: string,
    requestSteering: RequestSteeringInbox,
    onAccepted: () => void,
  ): Promise<void> {
    const localWs = {
      send: (data: string) =>
        this.publishRaw(data, { environmentId, sessionId }),
    } as WebSocket;
    await environment.requests.handle(localWs, request, {
      toolApprovalController: this.toolApprovals,
      requestSteering,
      durableApprovals: request.command === undefined,
      onAccepted,
    });
  }

  private publishRaw(
    data: string,
    context: { environmentId: string; sessionId: string },
  ): void {
    try {
      const parsed = JSON.parse(data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return;
      this.publish({
        ...(parsed as JsonObject),
        sessionId: context.sessionId,
        environment: context.environmentId,
      });
    } catch {
      this.publish({
        type: "control",
        name: "local_runtime_invalid_event",
        output: data,
      });
    }
  }

  private publish(payload: JsonObject): void {
    const requestId = getString(payload.requestId);
    const active = requestId ? this.activeRequests.get(requestId) : undefined;
    this.activity.observe(payload, active);
    if (active) {
      if (active.opening && payload.name === "session.messages.updated") {
        active.opening.finish();
        delete active.opening;
      }
      active.lastEventAt = Date.now();
      active.lastEventName =
        getString(payload.name) || getString(payload.type) || "event";
      appendRequestReplayEvent(active.events, payload);
      if (payload.type === "completed") {
        active.finalState = {
          status: "completed",
          output: getString(payload.output),
          ...outputStopReasonFields(payload.disposition !== "blocked" && payload.outputStopReason),
          ...sessionReferenceFields(payload.output, payload.disposition !== "blocked" && payload.sessionReferences),
          completedAt: Date.now(),
        };
      }
      if (payload.type === "failed") {
        active.finalState = {
          status: "failed",
          error: getString(payload.error),
          completedAt: Date.now(),
        };
      }
    }
    this.realtime.broadcast(payload);
    if (payload.name === "request.lifecycle.changed") {
      this.realtime.broadcast({
        type: "workspace_changed",
        environment: payload.environment,
        resources: ["approvals", "sessions"],
      });
    }
  }
}
