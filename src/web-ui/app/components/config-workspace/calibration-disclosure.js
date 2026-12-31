export function rememberCalibrationDisclosure(state, details) {
  const key = details?.dataset?.calibrationKey;
  if (!key) return;
  if (details.open) state.expandedCalibrationKeys.add(key);
  else state.expandedCalibrationKeys.delete(key);
}

export function createConfigCalibrationDisclosure({ state, root }) {
  let active = false;

  function setActive(nextActive) {
    const enteringConfig = nextActive && !active;
    active = nextActive;
    if (!enteringConfig) return;

    state.expandedCalibrationKeys.clear();
    for (const details of root.querySelectorAll("details[data-calibration-key]")) {
      details.open = false;
    }
  }

  return { setActive };
}
