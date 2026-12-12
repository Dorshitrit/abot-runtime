import { expect, test } from "vitest";
import {
  createAdmissionController,
  createAdmissionFixture,
  createAdmissionStage,
} from "./support/compaction-admission-fixture.js";

// A 32,000-token window leaves 26,704 input tokens, so a 2,048-token reserve leaves 24,656.
const WITHIN_RESERVE = 24_656;
const INSIDE_RESERVE = 24_657;

test.each([
  { nextStepReserveTokens: 2_048, admitted: [true, true] },
  { nextStepReserveTokens: undefined, admitted: [true, true] },
])(
  "a fitting, smaller projection may use the $nextStepReserveTokens-token writing reserve",
  async ({ nextStepReserveTokens, admitted }) => {
    const h = createAdmissionFixture({
      modelStep: "execution.decision", contextWindowTokens: 32_000,
      counts: [28_000, WITHIN_RESERVE, INSIDE_RESERVE, 20_000],
    });
    const stage = {
      ...createAdmissionStage("active_request", "active"),
      ...(nextStepReserveTokens === undefined ? {} : { nextStepReserveTokens }),
    };
    const prepare = stage.prepare.getMockImplementation()!;
    const answers: boolean[] = [];
    stage.prepare.mockImplementation(async (messages, context) => {
      for (const label of ["within the reserve", "inside the reserve"]) {
        answers.push(await context!.canRetainProjection!([...messages, { role: "system", content: label }]));
      }
      return prepare(messages, context);
    });

    await expect(h.run(createAdmissionController([stage]))).resolves.toBe("ok");
    expect(answers).toEqual(admitted);
  },
);
