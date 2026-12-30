import { describe, expect, test } from "vitest";

import { createDefaultToolRegistry } from "../default-adapters.js";

describe("bundled plugin default registry", () => {
  test("discovers manifest-owned capabilities without explicit runtime config", () => {
    const registry = createDefaultToolRegistry();

    expect(registry.getDefinition("local_search")?.name).toBe("local_search");
    expect(registry.getImplementations().local_search).toBeTypeOf("function");
    expect(
      registry
        .listNormalInvocations?.()
        .find(({ toolName }) => toolName === "local_search")
        ?.contract.operations.map(({ operationId }) => operationId),
    ).toEqual(["search_local_files", "search_file_names"]);
  });
});
