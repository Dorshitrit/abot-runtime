import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createModelGatewayClient } from "../../model-gateway/client.js";
import { resetModelIoTraceConfig } from "../../model-gateway/model-io-trace.js";
import { createModelGatewayServer } from "../../model-gateway/server.js";
import { SessionService } from "../../sessions/session-service.js";
import { resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { ROOT_OUTPUT_POLICIES } from "./support/root-invalid-output-fixture.js";
import { disposeCompositionFixtures } from "./support/runtime-composition-fixture.js";
import { createFailureHarness } from "./support/super-handler-failure-fixture.js";

const apiKeyEnv = "FIXTURE_ANTHROPIC_PRESENTATION_KEY";
const baseUrl = "https://anthropic.test/v1";
const modelPolicy = {
  providers: { fixture: { type: "anthropic", baseUrl, apiKeyEnv } },
  profiles: {
    "invalid-output-test": { provider: "fixture", model: "claude-haiku-5-5", contextWindowTokens: 128_000 },
  },
  defaults: { profileId: "invalid-output-test" },
};
const countUrl = `${baseUrl}/messages/count_tokens`;
const cases = ROOT_OUTPUT_POLICIES.flatMap(({ policyId, decisionStep }) =>
  (["count", "generation"] as const).map((stage) => ({ policyId, decisionStep, stage })));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await disposeCompositionFixtures();
  resetDebugLoggerConfig();
  resetModelIoTraceConfig();
});

test.each(cases)(
  "$policyId presents a safe Anthropic $stage rejection live, in replay and on reopening",
  async ({ policyId, decisionStep, stage }) => {
    const h = await createFailureHarness(policyId);
    const runtimeConfig = { ...h.runtimeConfig, models: modelPolicy };
    const { rootDir, sessionsDir } = runtimeConfig.paths;
    await writeFile(join(rootDir, "runtime.config.json"), JSON.stringify({
      logging: { enabled: false }, models: modelPolicy, requestRunner: { configRef: "./request-runner.config.json" },
    }));
    const sessionStore = new SessionService({ sessionsDir });
    await sessionStore.getOrCreateSession("failure-session");
    await sessionStore.updateSessionTitle("failure-session", "Existing conversation");

    // Real HTTP between the runtime and gateway. Only the upstream provider is simulated.
    vi.stubEnv(apiKeyEnv, "PRIVATE_FIXTURE_KEY");
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (stage === "generation" && String(input) === countUrl)
        return Response.json({ input_tokens: 1000 });
      return Response.json({
        type: "error", error: { type: "authentication_error", message: "invalid x-api-key" },
        request_id: "PRIVATE_REQUEST_ID",
      }, { status: 401 });
    });
    const gateway = createModelGatewayServer({ rootDir, modelPolicy, fetchImpl });
    try {
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      const address = gateway.address();
      if (!address || typeof address === "string") throw new Error("fixture_port_missing");
      const client = createModelGatewayClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      const count = vi.spyOn(client, "countInputTokens");
      await h.run(client.invoke, {
        runtimeConfig, sessionStore, modelGatewayClient: client,
        abortSignal: AbortSignal.timeout(5_000), durableApprovals: true,
        approvalExecution: { activation: { activationId: "activation", ownerEpoch: "owner" } },
      });
      // A known authentication failure must not start degraded finalization on the same provider.
      expect(count.mock.calls.map(([input]) => input.modelStep)).toEqual([decisionStep]);
      expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual(
        stage === "count" ? [countUrl] : [countUrl, `${baseUrl}/messages`],
      );
    } finally {
      await new Promise<void>((resolve) => {
        gateway.close(() => resolve());
        gateway.closeAllConnections();
      });
    }

    const failures = h.events.filter((event) => event.type === "failed");
    expect(failures).toHaveLength(1);
    expect(h.events.some((event) => event.type === "completed")).toBe(false);
    const [failure] = failures;
    const diagnostic = stage === "count" ? "bridge_input_token_count_failed" : "bridge_request_failed";
    expect(failure?.error).toContain(`${diagnostic}:401:`);
    expect(failure?.error).toContain("PRIVATE_REQUEST_ID");
    const reopened = new SessionService({ sessionsDir });
    const replay = await reopened.getRequestReplayById("failure-request");
    expect(replay?.events.filter((event) => event.type === "failed")).toEqual(failures);
    if (replay?.finalState?.status !== "failed") throw new Error("missing_failed_state");
    const message = replay.finalState.details?.stoppedResponse;
    expect(message).toContain("Anthropic");
    expect(message).toContain("401");
    expect(message).toContain("invalid x-api-key");
    expect(message).not.toMatch(/PRIVATE_|bridge_|authentication_error/u);
    expect(failure?.details).toMatchObject({ stoppedResponse: message });
    const saved = await reopened.getSessionById("failure-session");
    const responses = saved?.messages.filter((entry) =>
      entry.requestId === "failure-request" && entry.role === "assistant");
    expect(responses).toMatchObject([{ kind: "terminal", content: message }]);
  },
);
