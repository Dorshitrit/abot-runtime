import { ModelOutputIncompleteError } from "../model/provider-completion.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { createRequestSteeringInbox } from "../request/request-steering.js";
import { runRequestRunner } from "../request/runner.js";
import {
  createRootInvalidOutputRequest,
  ROOT_OUTPUT_POLICIES,
  rootRespondOutput,
} from "./support/root-invalid-output-fixture.js";

const FIRST_UPDATE = "Use the updated request direction.";
const SECOND_UPDATE = "Apply the latest direction instead.";
const PHRASING = {
  failureNotice: "The current model response stopped before completion.",
  nextStep: "Continue from the established state in a follow-up request.",
};
const DEGRADED_OUTPUT = "The model reached its output-token limit before finishing its decision or response.\n\nReview the selected model and reasoning settings before continuing.";
const FRESH_OUTPUT = "The answer follows the latest request direction.";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

describe.each(ROOT_OUTPUT_POLICIES)(
  "$policyId incomplete output after steering retry",
  (policy) => {
    test.each(["decision", "response"] as const)(
      "finalizes incomplete %s from the internally retried request version",
      async (phase) => {
        const steering = createRequestSteeringInbox({
          requestId: "root-invalid-request",
        });
        const steps = [
          policy.decisionStep,
          policy.decisionStep,
          ...(phase === "response" ? [policy.responseStep, policy.responseStep] : [policy.decisionStep]),
        ];
        let next = 0;
        const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
          expect(input.modelStep).toBe(steps[next++]);
          if (next === 1) {
            expect(steering.snapshot().version).toBe(0);
            expect(
              steering.append({ steerId: "first", text: FIRST_UPDATE }).ok,
            ).toBe(true);
            return { text: rootRespondOutput(policy.policyId), meta: {} };
          }
          expect(steering.snapshot().version).toBe(1);
          expect(JSON.stringify(input.messages)).toContain(FIRST_UPDATE);
          if (input.modelStep === "degraded.finalization")
            return { text: JSON.stringify(PHRASING), meta: {} };
          if (phase === "response" && input.modelStep === policy.decisionStep)
            return { text: rootRespondOutput(policy.policyId), meta: {} };
          return {
            text: "Partial answer to the updated request",
            meta: { providerCompletionReason: "length", steeringVersion: 99 },
          };
        }));
        const request = createRootInvalidOutputRequest(
          invoke,
          policy.policyId,
          {
            requestSteering: steering,
          },
        );

        const result = await runRequestRunner(request);

        const expected = phase === "response" ? "Partial answer to the updated request" : DEGRADED_OUTPUT;
        expect(result.output).toBe(expected);
        expect(result.outputStopReason).toBe(phase === "response" ? "max_output_tokens" : undefined);
        if (phase === "decision") expect(result.finalObservation).toBeUndefined();
        expect(result.memoryCandidates).toBeUndefined();
        expect(next).toBe(steps.length);
        expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(
          expected,
        );
        expect(
          steering.append({ steerId: "too-late", text: SECOND_UPDATE }),
        ).toEqual({
          ok: false,
          reason: "request_not_active",
        });
        expect(steering.snapshot().version).toBe(1);
      },
    );

    test("steering during continuation discards both fragments and binds a fresh decision", async () => {
      const steering = createRequestSteeringInbox({ requestId: "root-invalid-request" });
      const steps = [
        policy.decisionStep, policy.responseStep, policy.responseStep, policy.decisionStep, policy.responseStep,
      ];
      let next = 0;
      const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async input => {
        expect(input.modelStep).toBe(steps[next++]);
        const wire = JSON.stringify(input.messages);
        if (next === 2) return { text: "A superseded answer", meta: { providerCompletionReason: "length" } };
        if (next === 3) {
          expect(wire).toContain("runtime_answer_tail_v1");
          expect(steering.append({ steerId: "new", text: FIRST_UPDATE }).ok).toBe(true);
          return { text: "ed answer.", meta: {} };
        }
        if (next > 3) {
          expect(wire).toContain(FIRST_UPDATE);
          expect(wire).not.toContain("runtime_answer_tail_v1");
        }
        return { text: input.modelStep === policy.decisionStep ? rootRespondOutput(policy.policyId) : FRESH_OUTPUT, meta: {} };
      }));
      const request = createRootInvalidOutputRequest(invoke, policy.policyId, { requestSteering: steering });
      const result = await runRequestRunner(request);
      expect(result.output).toBe(FRESH_OUTPUT);
      expect(result.outputStopReason).toBeUndefined();
      expect(next).toBe(steps.length);
      expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(FRESH_OUTPUT);
    });

    test("discards unknown-completion framing when a later update arrives during its generation", async () => {
      const steering = createRequestSteeringInbox({
        requestId: "root-invalid-request",
      });
      const steps = [
        policy.decisionStep,
        policy.decisionStep,
        "degraded.finalization",
        policy.decisionStep,
        policy.responseStep,
      ];
      let next = 0;
      const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
        expect(input.modelStep).toBe(steps[next++]);
        if (next === 1) {
          expect(
            steering.append({ steerId: "first", text: FIRST_UPDATE }).ok,
          ).toBe(true);
          return { text: rootRespondOutput(policy.policyId), meta: {} };
        }
        if (next === 2) {
          expect(JSON.stringify(input.messages)).toContain(FIRST_UPDATE);
          // The root knows output is incomplete, but an unknown reason supplies
          // no verified output-limit explanation and retains model-authored framing.
          throw new ModelOutputIncompleteError({
            outputLength: 22,
            providerCompletionReason: "unknown",
            steeringVersion: steering.snapshot().version,
          }, policy.decisionStep);
        }
        if (input.modelStep === "degraded.finalization") {
          expect(steering.snapshot().version).toBe(1);
          expect(
            steering.append({ steerId: "second", text: SECOND_UPDATE }).ok,
          ).toBe(true);
          return { text: JSON.stringify(PHRASING), meta: {} };
        }
        expect(steering.snapshot().version).toBe(2);
        expect(JSON.stringify(input.messages)).toContain(SECOND_UPDATE);
        return {
          text:
            input.modelStep === policy.decisionStep
              ? rootRespondOutput(policy.policyId)
              : FRESH_OUTPUT,
          meta: {},
        };
      }));
      const request = createRootInvalidOutputRequest(invoke, policy.policyId, {
        requestSteering: steering,
      });

      const result = await runRequestRunner(request);

      expect(result.output).toBe(FRESH_OUTPUT);
      expect(next).toBe(steps.length);
      expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(
        FRESH_OUTPUT,
      );
      expect(JSON.stringify(result)).not.toContain(PHRASING.failureNotice);
      expect(steering.snapshot().version).toBe(2);
      expect(
        steering.append({ steerId: "too-late", text: "Late update." }),
      ).toEqual({
        ok: false,
        reason: "request_not_active",
      });
    });

    test("discards an incomplete attempt superseded before output acceptance", async () => {
      const steering = createRequestSteeringInbox({
        requestId: "root-invalid-request",
      });
      const steps = [
        policy.decisionStep,
        policy.decisionStep,
        policy.responseStep,
      ];
      let next = 0;
      const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
        expect(input.modelStep).toBe(steps[next++]);
        if (next === 1) {
          expect(
            steering.append({ steerId: "first", text: FIRST_UPDATE }).ok,
          ).toBe(true);
          return {
            text: "SUPERSEDED_PARTIAL_OUTPUT",
            meta: { providerCompletionReason: "length" },
          };
        }
        expect(JSON.stringify(input.messages)).toContain(FIRST_UPDATE);
        return {
          text:
            input.modelStep === policy.decisionStep
              ? rootRespondOutput(policy.policyId)
              : FRESH_OUTPUT,
          meta: {},
        };
      }));
      const request = createRootInvalidOutputRequest(invoke, policy.policyId, {
        requestSteering: steering,
      });

      const result = await runRequestRunner(request);

      expect(result.output).toBe(FRESH_OUTPUT);
      expect(next).toBe(steps.length);
      expect(request.onAnswerToken).toHaveBeenCalledExactlyOnceWith(
        FRESH_OUTPUT,
      );
      expect(steering.snapshot().version).toBe(1);
    });
  },
);
