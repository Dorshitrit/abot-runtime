/** Load an explicitly bundled Home extension only when its workspace is ready. */
export function mountBundledPluginHome({ overview, getApiBase, getEnvironmentId, supported, ready, load }) {
  const doc = overview.ownerDocument;
  let active = false;
  let loading;
  let feature;
  let suspended = false;
  const eligible = () => active && !suspended && supported() && ready() && Boolean(getEnvironmentId());
  const canMount = () => eligible() && doc.visibilityState !== "hidden";
  function sync() {
    if (feature) {
      feature.update({ active: eligible(), environment: getEnvironmentId(), visible: doc.visibilityState !== "hidden" });
      return;
    }
    if (!canMount() || loading) return;
    loading = load().then(module => {
      loading = null;
      if (!canMount()) return;
      feature = module.mountHome({ overview, getApiBase });
      sync();
    }).catch(() => { loading = null; /* Optional bundled extension may be absent. */ });
  }
  doc.addEventListener("visibilitychange", sync);
  doc.defaultView?.addEventListener("pagehide", () => { suspended = true; sync(); });
  doc.defaultView?.addEventListener("pageshow", () => { suspended = false; sync(); });
  return { sync, setActive(value) { active = value; sync(); } };
}
