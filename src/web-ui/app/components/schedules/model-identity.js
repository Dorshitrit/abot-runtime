import { modelSelectorOptions } from "../../lib/model-selector-options.js";
import { renderProviderIcon } from "../model-provider-icon.js";

// Project the live catalog once per list or editor. Profile IDs remain the form values.
export function scheduleModelIdentities(models = []) {
  const options = modelSelectorOptions(models.map(model => ({
    ...model, label: model.label || model.name,
  })));
  return new Map(options.map((option, index) => [
    option.value,
    {
      id: option.value,
      label: option.label,
      provider: option.providerLabel || "Unknown provider",
      icon: renderProviderIcon(models[index].provider),
    },
  ]));
}
