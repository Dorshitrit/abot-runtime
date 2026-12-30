import { createAppearanceController } from "./controllers/appearance-controller.js";
import { createAppearanceDialog } from "./components/appearance-dialog.js";
import { COLOR_PALETTES } from "./lib/color-palettes.js";

export function createAppearanceFeature({ mount, storage }) {
  if (!mount) return;
  const doc = mount.ownerDocument;
  const toggle = doc.querySelector("[data-rail-toggle]");
  let view;
  const controller = createAppearanceController({
    storage,
    applyNavigationMode(mode) {
      doc.documentElement.dataset.navigation = mode;
      if (!toggle) return;
      toggle.title = mode === "icons" ? "Expand sidebar" : "Collapse sidebar";
      toggle.setAttribute("aria-label", toggle.title);
      toggle.setAttribute("aria-expanded", String(mode !== "icons"));
    },
    applyPalette(id) {
      doc.documentElement.dataset.palette = id;
      const theme = doc.querySelector('meta[name="theme-color"]');
      if (theme) theme.content = COLOR_PALETTES.find((palette) => palette.id === id).background;
    },
    onChange: (state) => view?.render(state),
  });
  view = createAppearanceDialog({
    mount,
    onOpen: () => controller.open(),
    onSelect: (id) => controller.select(id),
    onSelectNavigation: (mode) => controller.selectNavigationMode(mode),
    onSave: () => { void controller.save(); },
    onClose: () => controller.close(),
  });
  toggle?.addEventListener("click", controller.toggleNavigationMode);
  return {
    destroy() {
      toggle?.removeEventListener("click", controller.toggleNavigationMode);
      controller.destroy();
      view.destroy();
    },
  };
}
