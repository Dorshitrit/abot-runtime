import { expect, onTestFinished, test, vi } from "vitest";
import { SPARK_SESSION_ID } from "../../sessions/spark-session.js";
import { createInputValidationFixture } from "./support/input-validation-fixture.js";

test("the local Web API keeps SPARK chat available without serving or generating screens", async () => {
  vi.stubEnv("LLM_RUNTIME_DIR", "");
  const fixture = await createInputValidationFixture();
  onTestFinished(fixture.cleanup);

  const routes = [
    ["GET", ""], ["GET", "/content?revision=1"], ["GET", "/system-metrics"],
    ["GET", "/preferences"], ["PUT", "/preferences"], ["GET", "/settings"], ["PUT", "/settings"],
    ["POST", "/calibration/options"], ["POST", "/calibration/draft"],
    ["GET", "/runs"], ["POST", "/runs"], ["POST", "/runs/approval"], ["POST", "/runs/cancel"],
  ] as const;
  for (const [method, suffix] of routes) {
    const path = "runtime/spark-home" + suffix;
    const response = await fixture.request(method, path, method === "GET" ? undefined : "{}");
    expect(response.status, method + " " + path).toBe(404);
    expect(await response.json()).toEqual({ ok: false, error: "not_found" });
  }

  const chat = await fixture.request("GET", "runtime/spark/chat");
  expect(chat.status).toBe(200);
  expect(await chat.json()).toMatchObject({ ok: true, sessionId: SPARK_SESSION_ID });
});
