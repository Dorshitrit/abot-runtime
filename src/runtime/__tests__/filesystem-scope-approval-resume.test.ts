import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { successResult } from "../../plugin-sdk/index.js";
import { createSessionContinuationBlobs } from "../../sessions/request-lifecycle/continuation-blobs.js";
import type { SessionRecord } from "../../sessions/types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { RUNTIME_FILESYSTEM_SCOPE_KIND } from "../context/runtime-filesystem-scope.js";
import { createLocalRuntimeOwner } from "../local-host/app-owner.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import type { RuntimeConfig } from "../ports.js";
import { createExecApprovalScript } from "./support/exec-sensitive-approval-script.js";
import {
  assertFilesystemScope,
  capsules,
  filesystemScopeFixture,
} from "./support/filesystem-scope-integration-fixture.js";
import { makeOwnerControlPeer } from "./support/local-runtime-owner-peer.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each(["execution-agent-v1", "supervisor-worker-v1"] as const)(
  "%s restores the frozen root after a JSON snapshot and owner restart with changed configured root; executes once",
  async (policy) => {
    const fixture = await filesystemScopeFixture(policy);
    const originalRoot = fixture.config.paths.agentWorkDir;
    const laterRoot = fixture.directories[2]!;
    await mkdir(join(originalRoot, "LUNA"));
    await mkdir(join(laterRoot, "LUNA"));
    const execute = vi.fn<ToolModuleDeclaration["implementation"]>(
      async (params, context) => {
        const target = context!.runtimePathResolver!.resolve(
          String(params.path),
          {
            allowedLocations: ["agent_work"],
            requirePath: true,
          },
        );
        await writeFile(target.absolutePath, "exact approved body", {
          flag: "wx",
        });
        return successResult({ content: "Created the exact requested file." });
      },
    );
    const module: ToolModuleDeclaration = {
      definition: {
        name: "write_fixture",
        routingCapability: "filesystem_mutation",
        catalogGroups: ["write"],
        runtimePathBindings: [
          {
            operationId: "save_file",
            param: "path",
            base: "worker_working_directory",
          },
        ],
      },
      normalInvocation: {
        version: 1,
        operations: [
          {
            operationId: "save_file",
            summary: "Write an exact test marker under the runtime root.",
            effect: "mutating",
            approval: "request_policy",
            input: {
              type: "object",
              additionalProperties: false,
              properties: {
                path: { type: "string", minLength: 1, maxLength: 4096 },
              },
              required: ["path"],
            },
          },
          ...["inspect_marker", "discard_marker", "inspect_archive"].map(operationId => ({
            operationId, summary: operationId === "inspect_archive" ? "Check the archive." : "Check a fixture marker.",
            effect: "read_only" as const, approval: "request_policy" as const,
            input: { type: "object" as const, additionalProperties: false as const, properties: {}, required: [] },
          })),
        ],
      },
      prepareRequest: async (modules, preparation) => {
        expect(
          preparation?.runtimePathResolver?.resolve(".").absolutePath,
        ).toBe(originalRoot);
        return modules;
      },
      implementation: execute,
    };
    const base = policy === "execution-agent-v1" ? "LUNA" : null;
    const path = base ? "approved.txt" : "LUNA/approved.txt";
    const model = createExecApprovalScript(
      policy,
      [{
        capabilityId: "save_file", controls: { path },
        ...(policy === "supervisor-worker-v1" ? { operationObjective: `Save the marker at ${path}.` } : {}),
      }],
      "write",
    );
    const invoke = model.invoke.getMockImplementation()!;
    let rootEstablished = false;
    let inspectRestoredOffer = false;
    let requestedMissingTool = false;
    model.invoke.mockImplementation(async (input) => {
      const offer = capsules(input, "runtime_tool_search_results_v1")[0];
      if (inspectRestoredOffer && input.modelStep === "execution.decision") {
        inspectRestoredOffer = false;
        expect(offer).toMatchObject({ query: "marker" });
        expect(offer!.matches).toHaveLength(3);
        for (const capabilityId of ["save_file", "inspect_marker", "discard_marker"]) {
          expect(offer!.matches).toContainEqual(expect.objectContaining({ capabilityId }));
          expect(JSON.stringify(input.format)).toContain(JSON.stringify(capabilityId));
        }
        expect(offer).not.toHaveProperty("latestSearch");
        expect(offer?.searchHistory).toEqual({ attemptsThisRequest: 2, recent: [
          { query: "marker", returned: 3, attempts: 1 }, { query: "unmatched", returned: 0, attempts: 1 },
        ] });
        expect(JSON.stringify(input.format)).not.toContain('"inspect_archive"');
        expect(JSON.stringify(input.format)).not.toContain('"keepToolIds"');
      }
      if (input.modelStep === "execution.decision" && offer && !requestedMissingTool) {
        expect(offer.matches).toHaveLength(3);
        requestedMissingTool = true;
        return { text: JSON.stringify({ decision: { action: "search_tools", query: "unmatched" } }), meta: {} };
      }
      if (
        input.modelStep === "capability.controls" ||
        ["worker.evidence", "worker.decision", "worker.result"].includes(input.modelStep!)
      ) {
        assertFilesystemScope(input, originalRoot, base, false, {
          save_file: ["path"],
        });
      } else if (input.modelStep === "execution.decision") {
        const catalog = capsules(
          input,
          "runtime_tool_search_results_v1",
        )[0];
        const available =
          (catalog?.matches as unknown[] | undefined)?.length ?? 0;
        if (available)
          assertFilesystemScope(
            input,
            originalRoot,
            rootEstablished ? "LUNA" : null,
            !rootEstablished,
            { save_file: ["path"] },
          );
        else expect(capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND)).toEqual([]);
      } else expect(capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND)).toEqual([]);
      const result = await invoke(input);
      if (input.modelStep !== "execution.decision") return result;
      const parsed = JSON.parse(result.text);
      const selected = parsed.decision;
      if (selected.action === "search_tools") selected.query = "marker";
      if (selected.action === "invoke_capability") {
        expect(offer).toMatchObject({ latestSearch: { query: "unmatched", outcome: "no_matches" } });
        expect(JSON.stringify(input.format)).not.toContain('"keepToolIds"');
      }
      if (Object.hasOwn(selected, "workingDirectory")) {
        selected.workingDirectory = "LUNA";
        rootEstablished = true;
      }
      return { ...result, text: JSON.stringify(parsed) };
    });
    const owners: Awaited<ReturnType<typeof createLocalRuntimeOwner>>[] = [];
    const events: Record<string, unknown>[] = [];
    const { peer } = makeOwnerControlPeer("filesystem-approval-view");
    async function start(config: RuntimeConfig) {
      const owner = await createLocalRuntimeOwner(config, {
        models: model,
        tools: createConfiguredToolRegistry(config, [module]),
      });
      owners.push(owner);
      owner.subscribe((event) => events.push(event as Record<string, unknown>));
      return owner;
    }
    try {
      const initial = await start(fixture.config);
      await initial.call(
        "sessions.getOrCreateSession",
        ["filesystem-session"],
        peer,
      );
      await initial.call(
        "sessions.updateSessionTitle",
        ["filesystem-session", "Established fixture"],
        peer,
      );
      const outcome = await initial.call(
        "request.run",
        [
          {
            type: "run_request",
            requestId: "frozen-root-request",
            sessionId: "filesystem-session",
            text: "Create the exact marker in LUNA/approved.txt after approval.",
            toolPermissionMode: "ask",
            agentMode: "reasoning",
            modelPreference: { profileId: "scripted", scope: "all" },
          },
          { durableApprovals: true, approvalAvailable: true },
        ],
        peer,
      );
      expect(events.filter((event) => event.type === "failed")).toEqual([]);
      expect(outcome).toMatchObject({ kind: "awaiting_approval" });
      expect(execute).not.toHaveBeenCalled();
      const pending = (await initial.call(
        "request.approvals",
        ["filesystem-session"],
        peer,
      )) as LocalPendingToolApproval[];
      expect(pending).toHaveLength(1);
      const session = (await initial.call(
        "sessions.getSessionById",
        ["filesystem-session"],
        peer,
      )) as SessionRecord;
      const continuation = session.requests!.find(
        (request) => request.requestId === "frozen-root-request",
      )!.lifecycle!.wait!.continuation;
      const snapshot = await createSessionContinuationBlobs(
        fixture.config.paths.sessionsDir,
      ).readContinuation("filesystem-session", continuation);
      expect(JSON.parse(JSON.stringify(snapshot))).toMatchObject({
        requestWorkingDirectory: originalRoot,
      });
      inspectRestoredOffer = policy === "execution-agent-v1";
      const beforeResume = model.invoke.mock.calls.length;
      await initial.stop();
      await initial.whenIdle?.();
      const resumed = await start({
        ...fixture.config,
        paths: { ...fixture.config.paths, agentWorkDir: laterRoot },
      });
      expect(
        await resumed.call("request.approvals", ["filesystem-session"], peer),
      ).toEqual(pending);
      expect(model.invoke).toHaveBeenCalledTimes(beforeResume);
      const command = {
        sessionId: "filesystem-session",
        requestId: "frozen-root-request",
        approvalId: pending[0]!.request.approvalId,
        ...pending[0]!.wait!,
        commandId: "approve-once",
        approved: true,
      };
      expect(
        await resumed.call("request.approval.decide", [command], peer),
      ).toEqual({ accepted: true });
      expect(
        await resumed.call("request.approval.decide", [command], peer),
      ).toEqual({ accepted: true, duplicate: true });
      await resumed.whenIdle?.();
      expect(inspectRestoredOffer).toBe(false);
      const resumedScopes = model.invoke.mock.calls.slice(beforeResume).flatMap(
        ([input]) => capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND),
      );
      expect(resumedScopes.length).toBeGreaterThan(0);
      for (const scope of resumedScopes) {
        expect(scope).toMatchObject({ agentWorkRoot: originalRoot, workingDirectory: base });
        expect((scope.applicability as Record<string, unknown>).pathControls)
          .toEqual({ save_file: ["path"] });
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(
        await readFile(join(originalRoot, "LUNA", "approved.txt"), "utf8"),
      ).toBe("exact approved body");
      await expect(
        readFile(join(laterRoot, "LUNA", "approved.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        model.invoke.mock.calls.filter(
          ([input]) => input.modelStep === "capability.controls",
        ),
      ).toHaveLength(policy === "execution-agent-v1" ? 0 : 1);
      expect(
        await resumed.call("request.approvals", ["filesystem-session"], peer),
      ).toEqual([]);
      const completed = (await resumed.call(
        "sessions.getSessionById",
        ["filesystem-session"],
        peer,
      )) as SessionRecord;
      expect(
        completed.requests!.find(
          (request) => request.requestId === "frozen-root-request",
        )!.status,
      ).toBe("completed");
    } finally {
      for (const owner of owners.reverse()) {
        await owner.stop();
        await owner.whenIdle?.();
      }
      await fixture.close();
    }
  },
  20_000,
);
