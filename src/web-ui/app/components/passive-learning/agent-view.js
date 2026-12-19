import { activitySummaryLabels, coWorkerActivityStates, coWorkerActivityTones, coWorkerAgentState, workspaceActivityNotice } from "./agent-state.js";
import { activityHeaderMarkup } from "./activity-disclosures.js";
import { isObservationReviewActive } from "./processing-state.js";
import { sparkOrbit } from "../spark-orbit.js";

const art = `<div class="co-worker-art" aria-hidden="true"><div class="co-worker-orbit"><i data-orbit-phase="collection"></i><i data-orbit-phase="processing"></i><i data-orbit-phase="proactive"></i></div><div class="co-worker-core">${sparkOrbit}</div></div>`;
const heading = '<h3 data-agent-title tabindex="-1" data-learning-heading>ABot Spark</h3><p data-agent-description></p>';

function phaseIcon(path) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"></path></svg>`;
}

function homeActivityPhases() {
  const collection = phaseIcon("m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5");
  const learning = phaseIcon("M12 5a3 3 0 0 0-6 0 4 4 0 0 0-2 7 4 4 0 0 0 2 7 3 3 0 0 0 6 0V5a3 3 0 0 1 6 0 4 4 0 0 1 2 7 4 4 0 0 1-2 7 3 3 0 0 1-6 0M8 9c2 0 4 2 4 4 0-2 2-4 4-4M6 19v-3m12 3v-3");
  const proactive = phaseIcon("m14 2-11 12h8l-1 8 11-12h-8z");
  return `<div class="home-spark-phases">
    <div class="home-spark-phase" data-agent-phase="collection">${collection}<span data-home-collection-caption>Collection</span><p data-agent-collection data-learning-state>—</p><small data-agent-collection-time></small></div>
    <div class="home-spark-phase" data-agent-phase="processing" data-agent-processing-phase>${learning}<span>Learning</span><p data-agent-processing role="status">—</p><small data-agent-processing-time></small></div>
    <div class="home-spark-phase" data-agent-phase="proactive">${proactive}<span>Proactive</span><p data-agent-proactive>—</p><small data-agent-proactive-time></small></div>
  </div>`;
}

function homeSparkMarkup(actionMarkup) {
  return `<div class="home-spark-copy">
    <div class="home-spark-brand">${art} ABot Spark
      <span class="home-spark-badge">
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <path class="home-spark-pause" d="M6 4h4v16H6zM15 4h4v16h-4z"></path>
          <path class="home-spark-pulse" d="M2 12h5l3-8 4 16 3-8h5"></path>
          <path class="home-spark-alert" d="M12 3 2 21h20zM12 10v4m0 3v.1"></path>
        </svg>
        <span data-agent-status>Connecting</span>
      </span>
    </div>
    ${heading}
  </div>
  ${homeActivityPhases()}
  ${actionMarkup}`;
}

export function agentMarkup({ compact = false, actionMarkup = "" } = {}) {
  const content = compact ? homeSparkMarkup(actionMarkup) : activityHeaderMarkup();
  return `<section class="co-worker-agent${compact ? " home-spark" : ""}" data-coworker-agent data-agent-mode="quiet" data-motion="off" aria-label="ABot Spark activity">
    ${content}
  </section>`;
}

export function renderAgent(root, snapshot) {
  const agent = root.querySelector("[data-coworker-agent]");
  if (!agent) return;
  const state = coWorkerAgentState(snapshot);
  agent.setAttribute("data-agent-mode", state.mode);
  agent.querySelector("[data-agent-processing-phase]").setAttribute("data-processing-active", String(!snapshot.statusError && isObservationReviewActive(snapshot.status)));
  const setText = (selector, value) => { const node = agent.querySelector(selector); if (node.textContent !== value) node.textContent = value; };
  const homeCaption = agent.querySelector("[data-home-collection-caption]");
  if (homeCaption) {
    setText("[data-agent-status]", state.label);
    setText("[data-agent-title]", state.title);
    setText("[data-agent-description]", state.description);
    homeCaption.hidden = Boolean(snapshot.status && !snapshot.status.preferences.enabled);
  } else {
    const notice = workspaceActivityNotice(snapshot);
    setText("[data-agent-description]", notice);
    agent.querySelector("[data-agent-description]").hidden = !notice;
  }
  const states = coWorkerActivityStates(snapshot.status, { collectionCaption: !homeCaption });
  const summaries = homeCaption ? null : activitySummaryLabels(snapshot, states);
  const tones = coWorkerActivityTones(snapshot.status);
  for (const [key, [label, time]] of Object.entries(states)) {
    const tone = snapshot.statusError ? "attention" : tones[key];
    setText(`[data-agent-${key}]`, label);
    agent.querySelector(`[data-agent-${key}]`).setAttribute("data-phase-state", tone);
    agent.querySelector(`[data-agent-phase="${key}"]`).setAttribute("data-phase-state", tone);
    if (summaries) setText(`[data-activity-summary="${key}"]`, summaries[key]);
    else agent.querySelector(`[data-orbit-phase="${key}"]`).setAttribute("data-phase-state", tone);
    setText(`[data-agent-${key}-time]`, time);
  }
}
