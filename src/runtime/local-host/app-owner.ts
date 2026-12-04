import { createSocketConnectionService } from "../socket-connection/service.js";
import { createLocalOwnerBridge } from "./app-bridge.js";
import { createLocalOwnerAgents } from "./app-agents.js";
import { createLocalRuntimeMaintenance, isLocalMaintenanceMethod } from "./app-maintenance.js";
import type WebSocket from "ws";
import {
  createRuntimeApplication,
  type RuntimeApplication,
  type RuntimeDependencyOverrides,
} from "../composition.js";
import type { RuntimeConfig } from "../ports.js";
import type { RunRequestMessage } from "../request/contracts.js";
import type { LocalRuntimeOwner, LocalRuntimePeer } from "./contracts.js";
import { LocalMemoryDispatcher } from "./app-memory-dispatch.js";
import {
  LocalRequestControls,
  type LocalRequestRunOptions,
} from "./app-request-control.js";
import { dispatchLocalServiceCall } from "./app-service-dispatch.js";
import { LocalRuntimeOwnerActivity } from "./owner-activity.js";
import { dispatchLocalLearningCall } from "./app-learning-dispatch.js";
import { projectLearningChangedEvent } from "./learning-events.js";
import { SavedRequestApprovals } from "./saved-approvals.js";
import {
  isLocalNativePermissionMethod,
  LocalNativePermissions,
} from "./app-native-permissions.js";
import {
  steeringInputDiagnosticFields,
  steeringResultDiagnosticFields,
  traceLocalRequest,
  traceLocalRequestFailure,
} from "./local-request-diagnostics.js";
import type { RequestSteeringAppendResult } from "../request/request-steering.js";
import { SparkHomeAppearanceHost } from "../spark-home/appearance-host.js";
import { bindSparkHomeOwnerActivity } from "./spark-home-owner-activity.js";

export async function createLocalRuntimeOwner(
  config: RuntimeConfig,
  overrides: RuntimeDependencyOverrides = {},
): Promise<LocalRuntimeOwner> {
  const listeners = new Set<(event: unknown) => void>();
  const publish = (event: unknown) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        /* A subscribing view cannot change canonical request execution. */
      }
    }
  };
  const controls = new LocalRequestControls(publish);
  const activity = new LocalRuntimeOwnerActivity();
  const nativePermissions = new LocalNativePermissions();
  const homeAppearance = new SparkHomeAppearanceHost();
  const application = createRuntimeApplication(config, {
    ...overrides,
    scheduledRequestOptions: (run) => controls.scheduled(run),
    sparkHomeAppearance: () => homeAppearance.read(),
  });
  const unsubscribeHome = bindSparkHomeOwnerActivity(application.services.sparkHomeGeneration, activity, publish);
  const maintenance = createLocalRuntimeMaintenance({ services: application.services, activity });
  const memory = new LocalMemoryDispatcher(application.services.longTermMemory);
  const savedApprovals = new SavedRequestApprovals(
    application,
    controls,
    activity,
    publish,
  );
  const unsubscribe = application.subscribeScheduledEvents((event) => {
    publish({ type: "scheduled.event", event });
    if (event.type === "completed" || event.type === "failed")
      controls.finish(
        String(event.requestId),
        event.type === "completed" ? "scheduled_completed" : "scheduled_failed",
      );
  });
  const unsubscribeLearning = application.services.passiveLearning?.subscribe(
    (change) => {
      const event = projectLearningChangedEvent(change);
      publish({ type: "learning.changed", ...(event ? { event } : {}) });
    },
  );
  const unsubscribeBasket = application.services.informationBasket?.subscribeChanges(() => {
    publish({ type: "information-basket.changed" });
  });
  try {
    await savedApprovals.recover();
    await application.start();
  } catch (error) {
    activity.stop();
    application.services.requestAdmission?.close();
    unsubscribe();
    unsubscribeLearning?.();
    unsubscribeBasket?.();
    unsubscribeHome();
    await application.stop();
    throw error;
  }
  let shutdown: Promise<void> | undefined;
  let retiredAgents: Promise<void> | undefined;
  const agents = createLocalOwnerAgents(application.services, (method, args, peer) => owner.call(method, args, peer),
    publish, operation => activity.run(operation));
  listeners.add(agents.receive);
  const bridge = createLocalOwnerBridge(config, peer => controls.hasActivePeer(peer));
  const socket = createSocketConnectionService(config, {
    start: (connection, preserveIdentity) => bridge.start(connection, owner, preserveIdentity),
    pause: bridge.pause, stop: bridge.stop, getStatus: bridge.getStatus, fence: bridge.fence,
    createPhoneInvitation: bridge.createPhoneInvitation,
  });
  const owner: LocalRuntimeOwner = {
    call(method, args, peer) {
      if (isLocalMaintenanceMethod(method)) {
        if (agents.isBusy()) return Promise.reject(new Error("runtime_maintenance_busy"));
        return maintenance.call(method, args);
      }
      return activity.run(async () => {
        if (method === "bridge.start") {
          if (args.length !== 1) throw new Error("runtime_bridge_connection_invalid");
          await socket.startLegacy(args[0]);
          return null;
        }
        if (method.startsWith("socketConnection.")) return socket.call(method, args);
        if (method.startsWith("agents.")) return agents.call(method, args);
        if (method === "sparkHomeHost.register") {
          if (args.length) throw new Error("spark_home_host_registration_invalid");
          homeAppearance.register(peer);
          return null;
        }
        if (isLocalNativePermissionMethod(method))
          return nativePermissions.call(method, args, peer);
        if (method === "controls.register") return controls.register(peer);
        if (method === "request.active")
          return controls.hasActiveRequest(args[0], args[1]);
        if (method === "request.approvals")
          return [
            ...(await savedApprovals.list(args[0])),
            ...controls.listApprovals(args[0]),
          ];
        if (method === "request.approval.decide")
          return (
            (await savedApprovals.decide(args[0], peer)) ??
            controls.decideApproval(args[0], peer)
          );
        if (method === "request.attach") {
          if (await savedApprovals.attach(args[0], args[1], peer)) return;
          return controls.attach(args[0], args[1], peer);
        }
        if (method === "request.steer") {
          const sessionId = controls.activeSessionId(args[0]);
          const fields = {
            ...steeringInputDiagnosticFields(args[0], args[1]),
            sessionId,
            peerId: peer.id,
            ownerEpoch: savedApprovals.ownerEpoch,
            environmentId: config.runtimeId,
          };
          traceLocalRequest("steer.owner_received", fields);
          try {
            if (sessionId)
              await application.services.sessions.assertInteractiveSession?.(
                sessionId,
              );
            const result = controls.steer(args[0], args[1]);
            traceLocalRequest("steer.owner_result", {
              ...fields,
              ...steeringResultDiagnosticFields(
                result as RequestSteeringAppendResult,
              ),
            });
            return result;
          } catch (error) {
            traceLocalRequestFailure("steer.owner_failed", fields, error);
            throw error;
          }
        }
        if (method === "request.cancel") {
          if (await savedApprovals.cancel(args[0], args[1], args[2]))
            return { accepted: true };
          return controls.cancel(args[0], args[1], args[2]);
        }
        if (method === "request.run")
          return savedApprovals.track(
            String((args[0] as RunRequestMessage)?.requestId),
            () =>
              runPeerRequest(
                application,
                controls,
                activity,
                savedApprovals,
                args,
                peer,
              ),
          );
        if (method.startsWith("memory.")) {
          const result = await memory.call(method, args, peer);
          if (
            [
              "memory.create",
              "memory.update",
              "memory.delete",
              "memory.clear",
            ].includes(method)
          )
            publish({ type: "learning.changed" });
          return result;
        }
        if (method.startsWith("learning."))
          return dispatchLocalLearningCall(
            application.services.passiveLearning,
            method,
            args,
          );
        return dispatchLocalServiceCall(application.services, method, args, overrides.sessions);
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      if (shutdown) return shutdown;
      activity.stop();
      const closingBridge = socket.stop();
      nativePermissions.stop();
      application.services.requestAdmission?.close();
      memory.stop();
      controls.stop();
      unsubscribe();
      unsubscribeLearning?.();
      unsubscribeBasket?.();
      unsubscribeHome();
      listeners.clear();
      retiredAgents = agents.stop();
      void retiredAgents.catch(() => {}); // Retirement holds the environment lease if cleanup fails.
      shutdown = Promise.all([closingBridge, application.stop()]).then(() => {});
      return shutdown;
    },
    isIdle() {
      if (!activity.isIdle() || agents.isBusy()) return false;
      return application.services.requestAdmission?.isIdle() ?? true;
    },
    async whenIdle() {
      await Promise.all([
        retiredAgents,
        activity.whenIdle(),
        application.services.requestAdmission?.whenIdle(),
      ]);
    },
  };
  // Existing scheduled Agents resume with the environment, even when no Web client is running.
  // A damaged optional workspace remains independently diagnosable through its own client.
  await socket.recover().catch(() => console.warn("Socket connection recovery needs attention."));
  await agents.recoverExisting().catch(() => console.error("Agent workspace recovery needs attention."));
  return owner;
}

async function runPeerRequest(
  application: RuntimeApplication,
  controls: LocalRequestControls,
  activity: LocalRuntimeOwnerActivity,
  savedApprovals: SavedRequestApprovals,
  args: readonly unknown[],
  peer: LocalRuntimePeer,
): Promise<import("../request/handler.js").RequestHandlerOutcome> {
  const message = args[0] as RunRequestMessage | undefined;
  if (!message || typeof message.requestId !== "string")
    throw new Error("local_runtime_request_invalid");
  const diagnosticFields = {
    requestId: message.requestId,
    sessionId:
      typeof message.sessionId === "string" ? message.sessionId : undefined,
    peerId: peer.id,
    ownerEpoch: savedApprovals.ownerEpoch,
    environmentId: application.services.config.runtimeId,
  };
  traceLocalRequest("run.received", diagnosticFields);
  if (typeof message.sessionId === "string")
    await application.services.sessions.assertInteractiveSession?.(
      message.sessionId,
    );
  const options = controls.ordinary(
    message.requestId,
    peer,
    (args[1] ?? {}) as LocalRequestRunOptions,
    typeof message.sessionId === "string" ? message.sessionId : "",
  );
  const durable =
    (args[1] as LocalRequestRunOptions | undefined)?.durableApprovals === true;
  if (durable)
    options.approvalExecution = { activation: savedApprovals.activation() };
  traceLocalRequest("run.control_ready", {
    ...diagnosticFields,
    activationId: options.approvalExecution?.activation.activationId,
  });
  const socket = {
    send(data: string) {
      controls.send(message.requestId, JSON.parse(data));
    },
  } as WebSocket;
  let diagnosticStage = "acceptance";
  try {
    options.onAccepted = async () => {
      await peer.callClient("request.accepted", [message.requestId]);
      activity.assertAcceptingRequests();
      diagnosticStage = "execution";
      traceLocalRequest("run.execution_started", diagnosticFields);
    };
    const result = await application.requests.handle(socket, message, options);
    traceLocalRequest("run.handler_settled", {
      ...diagnosticFields,
      awaitingApproval: result?.kind === "awaiting_approval",
    });
    diagnosticStage = "delivery_drain";
    await controls.drain(message.requestId);
    return result;
  } catch (error) {
    traceLocalRequestFailure(
      "run.failed",
      { ...diagnosticFields, stage: diagnosticStage },
      error,
    );
    throw error;
  } finally {
    controls.finish(message.requestId, "ordinary_handler_finally");
  }
}
