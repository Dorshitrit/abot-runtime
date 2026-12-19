import { readFileSync } from "node:fs";

import postcss from "postcss";
import { describe, expect, test } from "vitest";

const appUrl = new URL("../../web-ui/app/", import.meta.url);
const stylesUrl = new URL("styles/", appUrl);
const markup = readFileSync(new URL("index.html", appUrl), "utf8");
const styles = postcss.parse(
  readFileSync(new URL("styles.css", appUrl), "utf8").replace(
    /@import\s+(?:url\()?["']([^"']+)["']\)?;/g,
    (_, path) => readFileSync(new URL(path, appUrl), "utf8"),
  ),
);
const scrollbarOwner = readFileSync(
  new URL("00-tokens-base.css", stylesUrl),
  "utf8",
);

function mobileDeclarations(selector: RegExp) {
  const declarations: Record<string, string> = {};
  styles.walkRules(selector, (rule) => {
    const media = rule.parent;
    if (media?.type !== "atrule" || !/max-width:\s*760px/.test(media.params)) return;
    rule.walkDecls(({ prop, value }) => {
      declarations[prop] = value;
    });
  });
  return declarations;
}

describe("web ui shell presentation", () => {
  test("the shared composer presents files above the message and keeps all controls in reading order", () => {
    const form = markup.match(/<form id="composerForm"[\s\S]*?<\/form>/g) ?? [];
    expect(form).toHaveLength(1);
    const elements = [...form[0]!.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    const controls = [
      "attachmentPreview", "composerInput", "attachmentButton", "modelSelectButton",
      "permissionModeButton", "agentModeButton", "reasoningBudgetButton", "composerContextWindow",
      "sendButton", "sendNextMenuButton", "stopButton",
    ];
    expect(elements.filter(id => controls.includes(id!))).toEqual(controls);
    for (const id of form[0]!.matchAll(/aria-controls="([^"]+)"/g)) {
      expect(elements).toContain(id[1]);
    }
  });

  test("the composer uses Appearance for the trigger colors, send action and attachment icon", () => {
    const colors = new Map<string, string>();
    styles.walkRules(rule => {
      rule.walkDecls(/^(background|color)$/, decl => {
        colors.set(rule.selector + " " + decl.prop, decl.value);
      });
    });
    expect(colors.get(".send-button background")).toBe("var(--accent)");
    expect(colors.get(".model-select-route color")).toBe("var(--accent)");
    expect(colors.get(".attachment-chip > svg color")).toBe("var(--accent)");
    expect(colors.get(".permission-mode-button.full color")).toBe("var(--amber)");
  });

  test("keeps the Home fade on the scroll row, transparent to clicks and inactive without overflow", () => {
    const edge: Record<string, string> = {};
    styles.walkRules(/\.home-workspace-body::before$/, rule => {
      rule.walkDecls(({ prop, value }) => { edge[prop] = value; });
    });
    expect(edge).toMatchObject({
      "grid-area": "1 / 1",
      "pointer-events": "none",
      background: expect.stringContaining("var(--bg)"),
      opacity: "0",
      "animation-timeline": "--home-scroll",
      "animation-range": "calc(100% - 24px) 100%",
    });
  });

  test("makes the ordinary conversation scroll region reachable by keyboard", () => {
    const messageRegion = markup.match(/<section\b[^>]*\bid="messagesList"[^>]*>/)?.[0];
    expect(messageRegion).toMatch(/\btabindex="0"/);
    expect(messageRegion).toMatch(/\baria-label="[^"]+"/);
  });

  test("uses the single conversations control as the rail-leading action", () => {
    expect(markup.match(/id="sessionsToggleButton"/g)).toHaveLength(1);
    expect(markup).not.toContain('class="rail-brand"');
    expect(markup.indexOf('id="sessionsToggleButton"')).toBeLessThan(
      markup.indexOf('class="rail-actions"'),
    );
    expect(markup).toContain('aria-controls="sessionsPanel"');
    expect(markup).toContain('aria-expanded="false"');
  });

  test("keeps environment and connection state in one rail status component", () => {
    const statusComponent = markup.match(
      /<div class="rail-runtime">([\s\S]*?)<\/nav>/,
    )?.[1];
    expect(statusComponent).toContain('id="agentPickerButton"');
    expect(statusComponent).toContain('id="connectionLabel"');
    expect(statusComponent).toContain('role="status"');
    expect(statusComponent).toContain('aria-live="polite"');
  });

  test("keeps Plugins in Tools and Appearance in the scrollable Settings group", () => {
    const rails = markup.match(/<nav\b[^>]*class="workspace-rail"[^>]*>[\s\S]*?<\/nav>/g) ?? [];
    expect(rails).toHaveLength(1);
    const actions = rails[0]!.match(/class="rail-actions">([\s\S]*?)<\/div>/)?.[1] ?? "";
    const [, tools, settings] = actions.split(/<span class="rail-group-title">(?:Tools|Settings)<\/span>/);
    expect(tools).toContain('id="pluginsWorkspaceButton"');
    expect(settings).toContain('id="appearanceRoot"');
    expect(markup.match(/id="appearanceRoot"/g)).toHaveLength(1);
  });

  test("scrolls mobile navigation horizontally as actions appear or disappear", () => {
    const rail = mobileDeclarations(/^(?!.*data-navigation).*\.workspace-rail$/);
    expect(rail).toMatchObject({
      display: "grid",
      "grid-auto-flow": "column",
      "grid-auto-columns": expect.stringMatching(/^minmax\(.+,\s*1fr\)$/),
      "overflow-x": "auto",
    });
    expect(rail["grid-template-columns"] ?? "none").toBe("none");
    expect(mobileDeclarations(/\.rail-actions$/).display).toBe("contents");
    expect(mobileDeclarations(/data-navigation=["']icons["'].*\.workspace-rail$/))
      .toHaveProperty("grid-auto-columns", "52px");
  });

  test("shares navigation styling and width across workspaces", () => {
    const overrides: string[] = [];
    styles.walkRules(/\.[\w-]+-workspace\b/, (rule) => {
      if (/\.(?:workspace-rail|workspace-brand|rail-|spark-rail-|notification-rail-)/.test(rule.selector)) {
        overrides.push(rule.selector);
      }
      rule.walkDecls("--workspace-rail-width", () => {
        overrides.push(rule.selector);
      });
    });
    expect(overrides).toEqual([]);
  });

  test("Home and navigation inherit the user's palette, including approval actions", () => {
    const overrides: string[] = [];
    styles.walkRules(/\.(?:home-|workspace-rail|rail-|notification-rail-|spark-rail-)/, (rule) => {
      rule.walkDecls(({ prop, value }) => {
        if (prop.includes("mask")) return;
        const fixedColor = /#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\(/i.test(value);
        const redefinesPalette = /^--(?:bg|panel|line|accent|text|muted)(?:-|$)/.test(prop);
        if (fixedColor || redefinesPalette) overrides.push(`${rule.selector} → ${prop}: ${value}`);
      });
    });
    expect(overrides).toEqual([]);
  });

  test("keeps Operations inside Configuration and outside dashboard rerenders", () => {
    expect(markup).not.toContain('id="operationsWorkspaceButton"');
    expect(markup).not.toContain('id="operationsWorkspacePanel"');
    expect(markup).not.toContain('id="closeOperationsWorkspaceButton"');
    const configuration = markup.slice(
      markup.indexOf('id="configWorkspacePanel"'),
      markup.indexOf('id="panelBackdrop"'),
    );
    expect(configuration).toContain(
      'id="configDashboard" class="config-dashboard"></div>',
    );
    expect(configuration).toContain('id="configOperationsSection"');
    for (const view of ["runtime", "logs", "health"]) {
      expect(configuration).toContain(`id="${view}Tab"`);
      expect(configuration).toContain(`id="${view}TabButton"`);
      expect(markup.match(new RegExp(`id="${view}Tab"`, "g"))).toHaveLength(1);
    }
  });

  test("keeps discoverable Firefox and WebKit scrollbars as the shared default", () => {
    expect(scrollbarOwner).toContain("scrollbar-width: thin");
    expect(scrollbarOwner).toContain("scrollbar-color:");
    expect(scrollbarOwner).toContain("::-webkit-scrollbar-thumb:hover");
    // Components with dedicated scroll controls may override this default.
    // The compact navigation's controls are covered by its behavior tests.
    expect(scrollbarOwner).not.toMatch(/scrollbar-width:\s*none/);
    expect(scrollbarOwner).not.toMatch(
      /::-webkit-scrollbar\s*\{[^}]*display:\s*none/,
    );
  });
});
