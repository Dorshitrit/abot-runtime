import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import type { NativeComputerResult } from "../../computer-access/computer/native-protocol.js";
import { DesktopBindings } from "../../../plugins/system/source/computer/desktop-bindings.js";
import { projectComputerResult } from "../../../plugins/system/source/computer/observation-result.js";
import { observeExternalResult } from "../adapters/registered-tool-worker-capabilities/result-observer.js";
import { computerRoute, desktopFixture } from "./computer-plugin-fixtures.js";

async function project(
  dispatch?: NativeComputerResult["dispatch"],
  imageFails = false,
  error?: NativeComputerResult["error"],
) {
  const native = { ...desktopFixture(), ...(dispatch ? { dispatch } : {}), ...(error ? { error } : {}) };
  const receipt = await projectComputerResult(
    {
      ref: "desktop-of-this-request",
      route: computerRoute,
      bindings: new DesktopBindings(),
    },
    native,
    {
      media: {
        writeImage: async () => {
          if (imageFails) throw new Error("Image admission failed");
          return {
            kind: "tool_image_v1",
            id: `image-${randomUUID()}`,
            mimeType: "image/png",
            size: 3,
            width: 1920,
            height: 1080,
            sha256: "0".repeat(64),
          };
        },
      },
    },
  );
  return {
    receipt,
    observed: observeExternalResult(
      {
        status: "executed",
        completionActions: [],
        result: {
          tool: dispatch ? "computer_act" : "computer_observe",
          ...receipt,
        },
      },
      undefined,
    ),
  };
}

test("an accepted native input preserves the dispatch receipt without claiming the requested effect", async () => {
  const { receipt, observed } = await project({
    status: "accepted",
    requestedInputCount: 2,
    acceptedInputCount: 2,
  });
  expect(observed.sourceIssueCode).toBeUndefined();
  expect(observed.result).toMatchObject({
    outcome: "succeeded",
  });
  expect(receipt.data?.requestedEffectVerified).toBe(false);
  expect(observed.result).not.toHaveProperty("content");
  const exact = observed.result.exactResult;
  if (exact?.kind !== "registered_tool_execution_result_v1") throw new Error("Missing tool result");
  expect(exact.result.content).toBe(receipt.content);
  const grounding = JSON.parse(exact.result.change!.content);
  expect(grounding).toMatchObject({
    desktop_ref: "desktop-of-this-request",
    requestedEffectVerified: false,
  });
  expect(observed.result.exactResult).toMatchObject({
    result: { data: { dispatch: { acceptedInputCount: 2 } } },
  });
});

test("image failure retains the input effect without claiming overall success", async () => {
  const { receipt, observed } = await project(
    { status: "accepted", requestedInputCount: 2, acceptedInputCount: 2 },
    true,
  );
  expect(observed.result).toMatchObject({
    outcome: "failed",
    exactResult: { result: { change: receipt.change, data: { dispatch: { acceptedInputCount: 2 } } } },
  });
  expect(JSON.parse(receipt.change!.content)).toMatchObject({
    dispatch: { status: "accepted", requestedInputCount: 2, acceptedInputCount: 2 },
    requestedEffectVerified: false,
  });
  expect(observed.sourceIssueCode).toBe("computer_image_unavailable");
});

test.each([
  undefined,
  { code: "computer_input_partial", message: "Only part of the input was accepted." },
])("partial native input remains a failure with optional native error: %j", async (error) => {
  const { receipt, observed } = await project(
    { status: "partial", requestedInputCount: 4, acceptedInputCount: 2 },
    false,
    error,
  );
  expect(receipt.ok).toBe(false);
  expect(receipt.data).toMatchObject({
    dispatch: { status: "partial", requestedInputCount: 4, acceptedInputCount: 2 },
    error: { code: "computer_input_partial" },
  });
  expect(JSON.parse(receipt.change!.content).dispatch).toEqual(receipt.data?.dispatch);
  expect(observed.result).toMatchObject({
    outcome: "failed",
    exactResult: { result: { change: receipt.change, data: { dispatch: receipt.data?.dispatch } } },
  });
  expect(observed.sourceIssueCode).toBe("computer_input_partial");
});

test.each([
  undefined,
  { status: "not_dispatched", requestedInputCount: 2, acceptedInputCount: 0 },
  { status: "unknown", requestedInputCount: 2 },
  { status: "accepted", requestedInputCount: 0, acceptedInputCount: 0 },
] as const)(
  "observation or unconfirmed dispatch does not invent a mutation: %j",
  async (dispatch) => {
    const { receipt, observed } = await project(dispatch);
    expect(receipt).not.toHaveProperty("change");
    expect(observed.result).not.toHaveProperty("observedEffect");
    if (!dispatch) expect(observed.result.outcome).toBe("succeeded");
  },
);
