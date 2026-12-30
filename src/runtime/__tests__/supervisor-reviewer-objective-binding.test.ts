import { describe, expect, test } from "vitest";

import {
  buildSupervisorDecisionInstructions,
  createSupervisorDecisionFormat,
  parseSupervisorDecisionOutput,
} from "../steps/supervisor-decision/index.js";
import { SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT } from "../orchestration/role-calls/index.js";

describe("Supervisor routing with legacy Reviewer authority", () => {
  const registered = SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT.availableSubordinateContractIds;

  test("keeps the persisted authority separate from new model decisions", () => {
    expect(registered).toContain("reviewer");
    for (const allowedRoleIds of [undefined, registered, ["reviewer"] as const]) {
      const options = { allowedRoleIds, hasCompletedChildResult: true };
      const prompt = buildSupervisorDecisionInstructions(options);
      const format = createSupervisorDecisionFormat(options);
      expect(prompt).not.toMatch(/reviewer|independent audit/i);
      expect(prompt).toContain("require an exact successful result");
      expect(JSON.stringify(format.schema)).not.toContain("reviewer");
      expect(parseSupervisorDecisionOutput('{"decision":{"action":"respond"}}', options))
        .toMatchObject({ ok: true });
    }
  });

  test.each([{}, { objective: "Check the outcome." }])(
    "rejects a stale Reviewer selection even with an explicit registry %j",
    (fields) => {
      const text = JSON.stringify({
        decision: { action: "invoke_role", roleId: "reviewer", ...fields },
      });
      expect(parseSupervisorDecisionOutput(text, { allowedRoleIds: registered }))
        .toMatchObject({
          ok: false,
          stage: "domain_parser",
          issues: expect.arrayContaining([
            expect.objectContaining({ code: "supervisor_role_invalid" }),
          ]),
        });
    },
  );
});
