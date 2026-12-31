import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { toolDisplayName } from "./tool-identity.js";

function isAdvancedTemplate(template) {
  return template.level === "advanced";
}

function templateTextItems(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string" && item.trim());
}

function templateCountLabel(value, singular, plural = `${singular}s`) {
  if (!Number.isInteger(value) || value < 0) return "";
  return `${value} ${value === 1 ? singular : plural}`;
}

function renderTemplateFacts(template) {
  const counts = [templateCountLabel(template.stepCount, "step"),
    templateCountLabel(template.agentCount, "agent")];
  if (template.parallelGroupCount > 0) {
    counts.push(templateCountLabel(template.parallelGroupCount, "parallel group"));
  }
  return counts.filter(Boolean).map((label) => `<span>${escapeHtml(label)}</span>`).join("");
}

function renderTemplateDetails(label, items, className) {
  if (!items.length) return "";
  return `<span class="automation-template-detail ${className}">
    <span class="automation-template-detail-label">${label}</span>
    ${items.map((item) => `<span class="automation-template-detail-item">${escapeHtml(item)}</span>`).join("")}
  </span>`;
}

function renderTemplateNotes(template) {
  const highlights = renderTemplateDetails("What you'll explore", templateTextItems(template.highlights), "automation-template-learning");
  const outputs = renderTemplateDetails("Saved outputs", templateTextItems(template.outputFiles), "automation-template-outputs");
  const setup = renderTemplateDetails("Before running", templateTextItems([template.setup]), "automation-template-setup");
  if (!highlights && !outputs && !setup) return "";
  return `<details class="automation-template-notes">
    <summary>Template details<span class="sr-only"> for ${escapeHtml(template.title)}</span></summary>
    <div>${highlights}${outputs}${setup}</div>
  </details>`;
}

function renderTemplateRow(template) {
  const tools = templateTextItems(template.toolNames).map(toolDisplayName).join(" · ");
  return `<div class="automation-template-row" data-disclosure-id="template-${escapeHtml(template.id)}">
    <button type="button" class="automation-library-row" data-template-id="${escapeHtml(template.id)}" aria-label="Use ${escapeHtml(template.title)} template">
      ${workspaceIcon("workflow")}
      <span class="automation-library-copy">
        <strong dir="auto">${escapeHtml(template.title)}</strong>
        <span class="automation-template-description" dir="auto">${escapeHtml(template.description)}</span>
        <span class="automation-template-meta">
          <span class="automation-template-facts">${renderTemplateFacts(template)}</span>
          <span class="automation-template-tools">${escapeHtml(tools)}</span>
          <span>${escapeHtml(template.category)}</span>
        </span>
      </span>
      ${workspaceIcon("down")}
    </button>
    ${renderTemplateNotes(template)}
  </div>`;
}

function renderTemplateSection(templates, level, title) {
  if (!templates.length) return "";
  return `<section class="automation-template-section" aria-labelledby="automation-templates-${level}-title">
    <h4 id="automation-templates-${level}-title">${title} <span>${templates.length}</span></h4>
    ${templates.map(renderTemplateRow).join("")}
  </section>`;
}

export function renderAutomationTemplateGallery(snapshot) {
  const templates = Array.isArray(snapshot.templateCatalog?.templates)
    ? snapshot.templateCatalog.templates : [];
  const advanced = templates.filter(isAdvancedTemplate);
  const starters = templates.filter((template) => !isAdvancedTemplate(template));
  const emptyMessage = snapshot.templateCatalogError || (!snapshot.templateCatalog
    ? "Finding templates for your available tools…"
    : "No templates match the tools currently available in this environment.");
  return `<section class="automation-templates" aria-label="Automation templates">
    <p class="automation-template-heading">Choose a template to open an editable draft with your available tools. Review inputs, model and permissions before publishing.
      ${templates.length ? `<span class="automation-template-count sr-only">${templates.length} available</span>` : ""}</p>
    ${renderTemplateSection(advanced, "advanced", "Complete workflows")}
    ${renderTemplateSection(starters, "starter", "Starter templates")}
    ${templates.length ? "" : `<p class="automation-template-empty" role="status">${escapeHtml(emptyMessage)}</p>`}
  </section>`;
}
