import { expect, test, vi } from "vitest";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { filePayloadFixture, filePayloadInput } from "./support/execution-file-payload-fixture.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";

test.each([{ loaded: undefined }, { loaded: [] }, { loaded: ["read_text", "create_text", "edit_text"] }])(
  "RAW authoring receives no tool offer or contract with the EA working set %j", async ({ loaded }) => {
    const f = await filePayloadFixture();
    const input = filePayloadInput();
    const call = {
      ...input.call, workerCapabilityScope: { catalogGroupIds: ["read", "write"] },
      ...(loaded ? { capabilityDiscovery: { query: "read write", capabilityIds: loaded } } : {}),
    };
    const author = routeFilePayloadAuthor(f.request, { author: vi.fn() }, f.request.executionPolicy.authority);
    f.invoke.mockImplementationOnce(async ({ messages }) => {
      const context = JSON.stringify(messages);
      expect(context).not.toContain("execution_file_tools_v1");
      expect(context).not.toContain("toolPrefix");
      expect(context).not.toContain("invoke_capability");
      expect(context).toContain("evidencePrefix");
      return { text: filePayloadOutput(messages, "Missing source text.", "evidence"), meta: {} };
    });
    await expect(author.author({ ...input, call })).rejects.toMatchObject({
      code: "payload_author_evidence_required", message: "Missing source text.",
    });
    expect(f.invoke).toHaveBeenCalledOnce();
  },
);

test.each(["write", "abort"] as const)("the writer still supports RAW %s", async outcome => {
  const f = await filePayloadFixture();
  const body = outcome === "write" ? "EXACT_OUTPUT\r\n" : "A prerequisite change needs the Execution Agent.";
  f.invoke.mockImplementation(async input => ({
    text: filePayloadOutput(input.messages, body, outcome), meta: {},
  }));
  const author = routeFilePayloadAuthor(f.request, { author: vi.fn() }, f.request.executionPolicy.authority);
  const result = author.author(filePayloadInput());
  if (outcome === "abort") await expect(result).rejects.toMatchObject({ code: "payload_author_declined" });
  else await expect(result).resolves.toEqual({ status: "authored", body });
  expect(f.invoke).toHaveBeenCalledOnce();
});
