import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { fixtureFileWriter } from "./support/file-output-handler-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, onTestFinished, test } from "vitest";
import { RUNTIME_FILESYSTEM_SCOPE_KIND } from "../context/runtime-filesystem-scope.js";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  assertFilesystemScope,
  capsules,
  decision,
  filesystemScopeFixture,
  type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

test.each([false, true])("SUPER preserves the explicit project-relative target through Worker and payload (sandbox %s)", async (sandbox) => {
  // The default fixture is under .codex, which cannot be a shared agent work folder.
  let sandboxRoot: string | undefined;
  if (sandbox) {
    const dir = await mkdtemp(join(process.platform === "win32" ? homedir() : tmpdir(), "abot-scope-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    sandboxRoot = await realpath(dir);
  }
  const fixture = await filesystemScopeFixture("supervisor-worker-v1", 32_000, ["fixture-files.write_file"], sandboxRoot);
  const root = fixture.config.paths.agentWorkDir;
  const modelRoot = sandbox ? { relativeRoot: "." as const } : root;
  const body =
    "<!doctype html><title>LUNA</title><main>Exact requested artifact</main>\n";
  await mkdir(join(root, "LUNA"));
  const calls: readonly FilesystemScriptCall[] = [
    {
      step: "supervisor.decision",
      format: "supervisor_fused_routing",
      output: decision({
        action: "invoke_role",
        roleId: "planner",
        objective: "Create the exact LUNA artifact.",
        acknowledgement: "I will create the requested file.",
      }),
    },
    {
      step: "planner.decision",
      output: decision({
        action: "invoke_role",
        roleId: "worker",
        plan: {
          summary: "Create LUNA.",
          items: [{ workerCapabilityScope: { catalogGroupIds: ["write"] }, title: "Write", objective: "Write the exact LUNA file." }],
        },
      }),
    },
    {
      step: "worker.decision",
      output: (input) => workerFusedReply(input, {
        action: "invoke_capability",
        capabilityId: "write_complete_file",
        intent: "Write the exact file.",
        authoringObjective: `Write exactly ${JSON.stringify(body)}.`,
        selectionControls: { path: "LUNA/index.html" },
      }).text,
    },
    { step: "capability.controls", output: decision({ action: "invoke_capability", controls: {} }) },
    { step: "tool_payload.raw", output: body },
    { step: "worker.decision", output: (input) => workerFusedReply(input, { action: "return_result" }).text },
    {
      step: "planner.decision",
      output: (input) => {
        const child = capsules(input, "runtime_child_result").at(-1)!;
        expect(child).toMatchObject({
          roleId: "worker",
          outcome: "completed",
        });
        expect(JSON.parse(child.summary as string)).toMatchObject({ kind: "runtime_worker_execution_report_v1",
          executionOutcomes: [{ capabilityId: "write_complete_file", outcome: "succeeded" }] });
        return decision({
          action: "return_result",
          result: "The requested artifact was created.",
        });
      },
    },
    {
      step: "supervisor.decision",
      format: "supervisor_decision",
      output: (input) => {
        expect(capsules(input, "runtime_child_result").at(-1)).toMatchObject({
          roleId: "planner",
          outcome: "completed",
        });
        return decision({ action: "invoke_role", roleId: "reviewer" });
      },
    },
    {
      step: "reviewer.decision",
      output: (input) => {
        const audit = capsules(input, "runtime_reviewer_audit_v4")[0]!;
        const effects = audit.effects as {
          evidenceRef: string;
          outcome: string;
        }[];
        expect(effects).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ outcome: "succeeded" }),
          ]),
        );
        return decision({
          action: "report_gaps",
          reviewScopeId: (audit.auditScope as { reviewScopeId: string })
            .reviewScopeId,
          summary:
            "The write succeeded; independent runtime readback was not requested.",
          audit: {
            evidenceAssessments: effects.map(({ evidenceRef }) => ({
              evidenceRef,
              status: "supports",
              finding: "Successful write receipt.",
            })),
            completionAssessment: {
              status: "gap",
              evidenceRefs: effects.map(({ evidenceRef }) => evidenceRef),
              finding: "No independent readback in supplied evidence.",
            },
          },
          gaps: [
            {
              kind: "missing_evidence",
              subjectRefs: [],
              factRefs: [],
              evidenceRefs: [],
              summary: "No independent readback.",
            },
          ],
        });
      },
    },
    {
      step: "supervisor.decision",
      format: "supervisor_decision",
      output: (input) => {
        expect(capsules(input, "runtime_child_result").at(-1)).toMatchObject({
          roleId: "reviewer",
          outcome: "completed",
        });
        return decision({ action: "respond" });
      },
    },
    {
      step: "supervisor.response",
      output:
        "Created LUNA/index.html; independent readback remains outside the review evidence.",
    },
  ];
  const scripted = fixture.script(calls, (input) => {
    if (
      typeof input.format === "object" &&
      input.format?.name === "supervisor_fused_routing"
    ) {
      expect(JSON.stringify(input.format)).not.toContain("workingDirectory");
      expect(capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND)).toEqual([]);
    } else if (
      ["worker.decision", "capability.controls", "tool_payload.raw"].includes(
        input.modelStep!,
      )
    ) {
      assertFilesystemScope(input, modelRoot, null, false, {
        write_complete_file: ["path"],
      });
      const [scope] = capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND);
      expect(scope!.applicability).toMatchObject({
        relativePathBase: sandbox ? "relativeRoot" : "agentWorkRoot",
      });
      expect(JSON.stringify(input.messages)).not.toMatch(/remov(?:e|ing) (?:only |exactly )?(?:that |its |the )?(?:exact )?prefix/i);
    } else {
      expect(capsules(input, RUNTIME_FILESYSTEM_SCOPE_KIND)).toEqual([]);
    }
    if (input.modelStep === "worker.decision") {
      const assignments = capsules(input, "runtime_worker_assignment");
      expect(assignments).toEqual([expect.objectContaining({ parentCallId: "call-2" })]);
      expect(assignments[0]).not.toHaveProperty("workingDirectory");
    }
  });
  try {
    await fixture.run(scripted.model, createConfiguredToolRegistry(fixture.config, [fixtureFileWriter]));
    scripted.assertComplete();
    expect(fixture.events.filter((event) => event.type === "failed")).toEqual(
      [],
    );
    expect(
      fixture.events.filter((event) => event.type === "completed"),
    ).toHaveLength(1);
    expect(await readFile(join(root, "LUNA", "index.html"), "utf8")).toBe(body);
    await expect(readFile(join(root, "index.html"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      fixture.events.filter((event) => event.name === "tool.completed"),
    ).toEqual([expect.objectContaining({ tool: "write_file", ok: true })]);
  } finally {
    await fixture.close();
  }
}, 15_000);
