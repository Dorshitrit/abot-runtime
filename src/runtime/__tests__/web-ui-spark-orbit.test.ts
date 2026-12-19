import { readFileSync } from "node:fs";
import { transform } from "lightningcss";
import { expect, test } from "vitest";
import { createHomeWidgetsHarness } from "./support/home-widgets-harness.js";
// @ts-expect-error Browser-only module.
import { createHomeWidgetCard } from "../../web-ui/app/components/dashboard/widget-card.js";
// @ts-expect-error Browser-only module.
import { agentMarkup } from "../../web-ui/app/components/passive-learning/agent-view.js";
// @ts-expect-error Browser-only module.
import { sparkOrbit } from "../../web-ui/app/components/spark-orbit.js";

const app = new URL("../../web-ui/app/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, app), "utf8");

test("the same decorative Orbit mark renders on Home, Spark, and the compact learning card", () => {
  const { documentRoot } = createHomeWidgetsHarness();
  const { button } = createHomeWidgetCard({ documentRoot, id: "learning", label: "ABot Spark" });
  expect(agentMarkup()).toContain(sparkOrbit);
  expect(agentMarkup({ compact: true })).toContain(sparkOrbit);
  const mark = button.querySelector(".spark-orbit");
  expect(mark.getAttribute("aria-hidden")).toBe("true");
  expect(mark.getAttribute("viewBox")).toBe("0 0 100 100");
  const arc = mark.querySelector("path");
  expect(arc.getAttribute("d")).toBe("M54 13a37 37 0 1 0 33 33");
  expect(arc.getAttribute("stroke-width")).toBe("12");
  expect(arc.getAttribute("stroke-linecap")).toBe("round");
  const dot = mark.querySelector(".spark-orbit-dot");
  expect([dot.getAttribute("cx"), dot.getAttribute("cy"), dot.getAttribute("r")]).toEqual(["77", "23", "10"]);
  expect(mark.querySelector(".spark-orbit-aura").querySelectorAll("circle")).toHaveLength(2);
});

test("the Orbit stylesheet animates light only when motion is allowed and unread overrides working", () => {
  const path = "styles/54-spark-orbit.css";
  expect(read("styles.css")).toContain(path);
  const css = read(path);
  expect(() => transform({ filename: path, code: Buffer.from(css) })).not.toThrow();
  expect(css).toContain("color: var(--accent)");
  expect(css).not.toMatch(/transform|rotate|translate|scale\(/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^}]*\.spark-is-working[^}]*\.spark-orbit-dot\s*\{\s*animation: spark-orbit-light 2\.8s/);
  expect(css).toMatch(/\.spark-unread:not\(\[hidden\]\)\) \.spark-orbit-dot\s*\{\s*animation: none;\s*fill-opacity: 1;/);
  expect(css).toMatch(/\.spark-unread:not\(\[hidden\]\)\) \.spark-orbit-aura \{ opacity: 1; \}/);
});
