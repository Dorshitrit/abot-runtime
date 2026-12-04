import { describe, expect, test } from "vitest";

import { withinDeadline } from "../../../plugins/web/source/deadline.js";
import {
  WebPluginError,
  isWebPluginError,
} from "../../../plugins/web/source/errors.js";
import { parsePublicHttpUrl } from "../../../plugins/web/source/network-policy.js";
import {
  createPublicHttpClient,
  requestPinnedHop,
} from "../../../plugins/web/source/public-http.js";

const EXAMPLE_PUBLIC_IPV4 = [93, 184, 216, 34].join(".");

describe("Web plugin shared transport compatibility", () => {
  test("preserves plugin error identity and codes for URL and deadline failures", async () => {
    expect(() => parsePublicHttpUrl("http://127.0.0.1")).toThrow(
      WebPluginError,
    );
    await expect(withinDeadline(Promise.resolve("unused"), Date.now() - 1)).rejects.toMatchObject({
      name: "WebPluginError",
      code: "web_request_timed_out",
    });
    const controller = new AbortController();
    controller.abort();
    const operations = [
      createPublicHttpClient({
        resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
        requestHop: async () => {
          throw new Error("Private DNS must be rejected before transport.");
        },
      }).get({ url: "https://example.com" }),
      createPublicHttpClient().get({ url: "file:///private" }),
      withinDeadline(
        Promise.resolve("unused"),
        Date.now() + 1_000,
        controller.signal,
      ),
      createPublicHttpClient({
        resolveHost: async () => {
          throw new Error("An aborted request must not resolve the host.");
        },
        requestHop: async () => {
          throw new Error("An aborted request must not reach the transport.");
        },
      }).get({ url: "https://example.com", abortSignal: controller.signal }),
      requestPinnedHop({
        url: new URL("https://example.com"),
        address: { address: EXAMPLE_PUBLIC_IPV4, family: 4 },
        headers: {},
        maxBytes: 1,
        timeoutMs: 1_000,
        abortSignal: controller.signal,
      }),
    ];
    const errors = await Promise.all(
      operations.map((operation) => operation.catch((error) => error)),
    );
    for (const error of errors) {
      expect(error).toBeInstanceOf(WebPluginError);
      expect(isWebPluginError(error)).toBe(true);
      expect(error.name).toBe("WebPluginError");
    }
    expect(errors[0].code).toBe("web_target_not_public");
    expect(errors[1].code).toBe("web_target_invalid");
    expect(errors.slice(2).map((error) => error.code)).toEqual(
      Array(3).fill("web_request_aborted"),
    );
  });
});
