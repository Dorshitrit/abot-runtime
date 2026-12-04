import { expect, it, vi } from "vitest";
import { createHomeWidgetsHarness } from "../../../src/runtime/__tests__/support/home-widgets-harness.js";
// @ts-expect-error Bundled browser module.
import { accountCardHeader } from "../home-ui/account-card.js";

it("disconnects only after confirmation on the currently mounted account card", () => {
  const { documentRoot, content } = createHomeWidgetsHarness();
  const disconnect = vi.fn();
  const header = accountCardHeader(documentRoot, {
    service: "Gmail", connected: true, url: "https://mail.google.com/", disconnect,
  });
  content.append(header);
  const options = header.querySelector("details");
  const start = options.querySelector(".home-account-menu-action");
  const confirm = options.querySelector(".home-account-danger");
  const cancel = options.querySelector(".home-account-cancel");
  options.open = true;
  start.dispatch("click");
  expect(documentRoot.activeElement).toBe(cancel);
  cancel.dispatch("click");
  expect(options.open).toBe(false);
  expect(disconnect).not.toHaveBeenCalled();
  options.open = true;
  start.dispatch("click");
  confirm.dispatch("click");
  expect(disconnect).toHaveBeenCalledOnce();
  options.open = true;
  start.dispatch("click");
  header.remove();
  confirm.dispatch("click");
  expect(disconnect).toHaveBeenCalledOnce();
});
