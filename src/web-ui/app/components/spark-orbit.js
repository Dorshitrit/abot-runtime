/** Shared decorative mark. Each host owns its dimensions and accessible name. */
export const sparkOrbit = `<svg class="spark-orbit" viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">
  <path d="M54 13a37 37 0 1 0 33 33" stroke="currentColor" stroke-width="12" stroke-linecap="round"></path>
  <g class="spark-orbit-aura" stroke="none">
    <circle cx="77" cy="23" r="17" opacity=".09"></circle>
    <circle cx="77" cy="23" r="14" opacity=".24"></circle>
  </g>
  <circle class="spark-orbit-dot" cx="77" cy="23" r="10" stroke="none"></circle>
</svg>`;

export function mountSparkOrbit(documentRoot) {
  const rail = documentRoot.body.querySelector("[data-spark-orbit-rail]");
  if (rail) rail.innerHTML = sparkOrbit;
}
