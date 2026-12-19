import type { ComposerPlanModel } from "../lib/composer-plan-model.js";

export declare function createComposerPlan(options?: {
  container?: HTMLElement | null;
  documentRoot?: Document;
}): {
  render(model: ComposerPlanModel | null, options?: {
    live?: boolean;
    stopped?: boolean;
    approvalCard?: HTMLElement | null;
  }): void;
  reset(): void;
};
