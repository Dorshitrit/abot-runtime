export function plannedTask(summary: string, objective = summary) {
  return { action: "create_plan", plan: { summary, items: [{ title: "Produce bounded outcome", objective }] } };
}
