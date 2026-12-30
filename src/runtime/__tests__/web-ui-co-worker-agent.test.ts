import { readFileSync } from "node:fs";
import { transform } from "lightningcss";
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_LEARNING_PREFERENCES } from "../passive-learning/store.js";
// @ts-expect-error Browser component has no declarations.
import { coWorkerAgentState, coWorkerActivityStates } from "../../web-ui/app/components/passive-learning/agent-state.js";
// @ts-expect-error Browser component has no declarations.
import { agentMarkup, renderAgent } from "../../web-ui/app/components/passive-learning/agent-view.js";
// @ts-expect-error Browser component has no declarations.
import { createAgentMotion } from "../../web-ui/app/components/passive-learning/agent-motion.js";
import { FakeElement } from "./support/fake-element.js";

function status() {
  return { preferences: { enabled: false, processingPaused: true, proactiveEnabled: true, modelProfileId: "model" },
    state: "off", pendingObservations: 0, processing: false,
    proactive: { state: "waiting", proposals: [] }, recentMemories: [] };
}
function rootFixture(compact = false) {
  const listeners = new Map<string, () => void>();
  const doc = { visibilityState: "visible", addEventListener: (key: string, callback: () => void) => listeners.set(key, callback),
    removeEventListener: (key: string) => listeners.delete(key) } as any;
  doc.createElement = (tag: string) => new FakeElement(tag, doc);
  const root: FakeElement = doc.createElement("section");
  root.innerHTML = agentMarkup({ compact });
  return { root, doc, listeners };
}

function expectPhaseState(root: FakeElement, phase: string, state: string) {
  if (root.querySelector(".home-spark"))
    expect(root.querySelector(`[data-orbit-phase="${phase}"]`)?.attributes.get("data-phase-state")).toBe(state);
  else expect(root.querySelector(`[data-agent-phase="${phase}"]`)?.querySelector("summary")).toBeTruthy();
  expect(root.querySelector(`[data-agent-phase="${phase}"]`)?.attributes.get("data-phase-state")).toBe(state);
  expect(root.querySelector(`[data-agent-${phase}]`)?.attributes.get("data-phase-state")).toBe(state);
}

describe("Co-worker state and motion", () => {
  test("Spark uses the current Appearance tokens for controls, statuses and knowledge", () => {
    for (const filename of ["41-co-worker-agent.css", "39-passive-learning.css"]) {
      const url = new URL(`../../web-ui/app/styles/${filename}`, import.meta.url);
      const css = readFileSync(url, "utf8");
      expect(() => transform({ filename, code: Buffer.from(css) })).not.toThrow();
      expect(css).toContain("var(--accent)");
      expect(css).toContain("var(--muted)");
      expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/i);
    }
  });

  test("a visible budget warning survives the compact header and clears on recovery", () => {
    const { root } = rootFixture();
    const current = status();
    current.proactive.state = "budget_limited";
    renderAgent(root, { status: current });
    const notice = root.querySelector("[data-agent-description]")!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("Budget reached");
    expect(root.querySelector('[data-activity-summary="proactive"]')?.textContent).toBe("Budget reached");
    current.proactive.state = "waiting";
    renderAgent(root, { status: current });
    expect(notice.hidden).toBe(true);
    expect(root.querySelector('[data-activity-summary="proactive"]')?.textContent).toBe("On");
  });
  test("fresh learning requests a model before offering processing", () => {
    const fresh = { ...status(), preferences: DEFAULT_LEARNING_PREFERENCES };
    expect(coWorkerActivityStates(fresh).processing[0]).toBe("Choose a model");
    expect(coWorkerAgentState({ status: fresh }).mode).toBe("quiet");
  });

  test("shows count progress independently from the interval and blocked observations", () => {
    const current = { ...status(), pendingObservations: 23, blockedObservations: 70,
      preferences: { ...status().preferences, processingPaused: false, modelProfileId: "local",
        analysisTrigger: "observations", analysisObservationCount: 100 } };
    expect(coWorkerActivityStates(current).processing).toEqual(["23 observations waiting", "23 / 100 eligible observations"]);
    expect(coWorkerActivityStates({ ...current, processing: true }).processing[0]).toBe("Processing now");
    expect(coWorkerActivityStates({ ...current, reviewPassRemaining: 20 }).processing[1]).toBe("20 observations left in this review");
  });

  test("proactive-only waiting is not presented as a stopped agent", () => {
    const snapshot = { status: status() };
    expect(coWorkerAgentState(snapshot).mode).toBe("waiting");
    const axes = coWorkerActivityStates(snapshot.status);
    expect(axes.collection[0]).toBe("Collection stopped");
    expect(axes.processing[0]).toBe("Paused");
    expect(axes.proactive[0]).toContain("Enabled");
  });
  test("shows model work independently of recording and stops motion state when it settles", () => {
    const snapshot = { status: { ...status(), proactive: { state: "reviewing", proposals: [] } } };
    expect(coWorkerAgentState(snapshot).mode).toBe("reviewing");
    snapshot.status.proactive.state = "waiting";
    expect(coWorkerAgentState(snapshot).mode).toBe("waiting");
    snapshot.status.preferences.proactiveEnabled = false;
    expect(coWorkerAgentState(snapshot).mode).toBe("quiet");
  });
  test("proposal history does not override the current proactive status", () => {
    const snapshot = { status: { ...status(), proactive: { state: "waiting", proposals: [{ status: "pending" }] } } };
    expect(coWorkerAgentState(snapshot).mode).toBe("waiting");
    snapshot.status.proactive.proposals[0]!.status = "delivered";
    expect(coWorkerAgentState(snapshot).mode).toBe("waiting");
    snapshot.status.proactive.proposals[0]!.status = "dismissed";
    expect(coWorkerAgentState(snapshot).mode).toBe("waiting");
    snapshot.status.proactive.state = "failed";
    expect(coWorkerAgentState(snapshot).mode).toBe("attention");
  });
  test("repeated renders retain the agent DOM instead of restarting animations", () => {
    const { root } = rootFixture();
    const snapshot = { status: status() };
    renderAgent(root, snapshot);
    const core = root.querySelector(".spark-orbit");
    expect(core).toBeTruthy();
    renderAgent(root, { ...snapshot, saving: true });
    expect(root.querySelector(".spark-orbit")).toBe(core);
  });
  test.each([false, true])("only Home retains orbit markers and both views reflect named phases in compact=%s", (compact) => {
    const { root } = rootFixture(compact);
    renderAgent(root, { status: status() });
    expect(root.querySelectorAll("[data-orbit-phase]")).toHaveLength(compact ? 3 : 0);
    expect(root.querySelectorAll("[data-activity-summary]")).toHaveLength(compact ? 0 : 3);
    expect(root.querySelector('[data-agent-phase="collection"]')?.querySelector("span")?.textContent).toBe("Collection");
    expect(root.querySelector('[data-agent-phase="processing"]')?.querySelector("span")?.textContent).toBe("Learning");
    expect(root.querySelector('[data-agent-phase="proactive"]')?.querySelector("span")?.textContent).toBe("Proactive");
    expectPhaseState(root, "collection", "off");
    expectPhaseState(root, "processing", "off");
    expectPhaseState(root, "proactive", "ready");
  });
  test("the Home collection caption appears once across on, off and reconnecting states", () => {
    const { root } = rootFixture(true);
    const current = status();
    const phase = root.querySelector('[data-agent-phase="collection"]')!;
    const caption = phase.querySelector("span")!;
    renderAgent(root, { status: current });
    expect(caption.hidden).toBe(false);
    expect(caption.textContent).toBe("Collection");
    expect(phase.querySelector("p")?.textContent).toBe("Stopped");
    current.preferences.enabled = true;
    current.state = "collecting";
    renderAgent(root, { status: current });
    expect(caption.hidden).toBe(false);
    expect(phase.querySelector("p")?.textContent).toBe("Collecting");
    renderAgent(root, {});
    expect(caption.hidden).toBe(false);
    expect(phase.querySelector("p")?.textContent).toBe("—");
  });
  test.each([false, true])("simultaneous activity updates independently without replacing markers in compact=%s", (compact) => {
    const { root } = rootFixture(compact);
    const current = { ...status(), collectionState: "collecting", processing: true,
      preferences: { ...status().preferences, enabled: true, processingPaused: false },
      proactive: { state: "reviewing", proposals: [] } };
    const selector = compact ? "[data-orbit-phase]" : "[data-activity-summary]";
    const markers = root.querySelectorAll(selector);
    expect(markers).toHaveLength(3);
    renderAgent(root, { status: current });
    for (const phase of ["collection", "processing", "proactive"]) expectPhaseState(root, phase, "active");
    current.collectionState = "disconnected";
    current.processing = false;
    current.pendingObservations = 4;
    current.proactive.state = "waiting";
    renderAgent(root, { status: current });
    expectPhaseState(root, "collection", "attention");
    expectPhaseState(root, "processing", "waiting");
    expectPhaseState(root, "proactive", "ready");
    current.collectionState = "starting";
    current.proactive.state = "failed";
    renderAgent(root, { status: current });
    expectPhaseState(root, "collection", "waiting");
    expectPhaseState(root, "proactive", "attention");
    for (const [index, marker] of root.querySelectorAll(selector).entries()) expect(marker).toBe(markers[index]);
  });
  test("an already running observation review remains active after processing is paused", () => {
    const { root } = rootFixture();
    const current = { ...status(), activeBatches: 1 };
    renderAgent(root, { status: current });
    expect(root.querySelector("[data-agent-processing]")?.textContent).toBe("Processing now");
    expectPhaseState(root, "processing", "active");
    current.activeBatches = 0;
    renderAgent(root, { status: current });
    expectPhaseState(root, "processing", "off");
  });
  test("connection errors stop stale active markers and reconnect restores current activity", () => {
    const { root } = rootFixture();
    const current = { ...status(), proactive: { state: "reviewing", proposals: [] } };
    renderAgent(root, { status: current });
    expectPhaseState(root, "proactive", "active");
    renderAgent(root, { status: current, statusError: "Disconnected" });
    for (const phase of ["collection", "processing", "proactive"]) expectPhaseState(root, phase, "attention");
    expect(root.querySelector("[data-agent-description]")?.textContent).toContain("last known");
    expect(root.querySelectorAll("[data-activity-summary]").map(node => node.textContent)).toEqual(["Unknown", "Unknown", "Unknown"]);
    renderAgent(root, { status: current });
    expect(root.querySelector("[data-agent-description]")?.hidden).toBe(true);
    expect(root.querySelectorAll("[data-activity-summary]").map(node => node.textContent)).toEqual(["Stopped", "Paused", "Reviewing"]);
    expectPhaseState(root, "collection", "off");
    expectPhaseState(root, "processing", "off");
    expectPhaseState(root, "proactive", "active");
  });
  test("visibility and navigation stop decoration without a timer or refresh", () => {
    const { root, doc, listeners } = rootFixture();
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      const motion = createAgentMotion(root);
      const agent = root.querySelector("[data-coworker-agent]");
      motion.update({ status: status(), learningActive: true, homeActive: false });
      expect(agent?.attributes.get("data-motion")).toBe("on");
      doc.visibilityState = "hidden"; listeners.get("visibilitychange")!();
      expect(agent?.attributes.get("data-motion")).toBe("off");
      doc.visibilityState = "visible";
      motion.update({ status: status(), learningActive: false, homeActive: false });
      expect(agent?.attributes.get("data-motion")).toBe("off");
      expect(timer).not.toHaveBeenCalled();
      motion.dispose(); expect(listeners.size).toBe(0);
    } finally { timer.mockRestore(); }
  });
});
