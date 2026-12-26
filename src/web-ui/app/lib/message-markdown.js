import MarkdownIt from "../vendor/markdown-it.js";
import { safeLinkHref } from "./message-url-policy.js";
import { parseWebSourceUrl } from "./source-url-policy.js";

const markdown = new MarkdownIt({
  html: false,
  breaks: true,
  linkify: true,
  typographer: false,
});

markdown.linkify.set({ fuzzyLink: true });

// Only server-provided ranges may become internal links. Keep titles out of
// Markdown tokenization, including linkification and external preview fetches.
function markSessionTitles(text, references) {
  if (!Array.isArray(references) || !references.length) return;
  // A fresh marker cannot be confused with literal or entity-encoded message text.
  const marker = "chat" + crypto.getRandomValues(new Uint32Array(3)).join("") + "x";
  let cursor = 0;
  const parts = [];
  const titles = [];
  for (const reference of references) {
    const { start, end, sessionId, messageId, requestId, createdAt } = reference ?? {};
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < cursor || end <= start || end > text.length ||
        typeof sessionId !== "string" || !sessionId.trim() || /[/:\\]|^\.|\.\./u.test(sessionId) ||
        typeof messageId !== "string" || !messageId.trim() || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
        (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim()))) return;
    const title = text.slice(start, end);
    if (!title.trim() || /[\r\n]/u.test(title)) return;
    parts.push(text.slice(cursor, start), `${marker}${titles.length}z`);
    titles.push(markdown.utils.escapeHtml(title));
    cursor = end;
  }
  return { source: parts.join("") + text.slice(cursor), marker, pattern: new RegExp(marker + "(\\d+)z", "gu"), titles };
}

const renderText = markdown.renderer.rules.text;
markdown.renderer.rules.text = (tokens, index, options, env, renderer) => {
  const text = renderText(tokens, index, options, env, renderer);
  const marked = env.sessionTitles;
  if (!marked || !text.includes(marked.marker) || isInsideLink(tokens, index)) return text;
  return text.replace(marked.pattern, (_, id) => {
    return `<button class="session-reference" type="button" dir="auto" title="Open conversation" data-session-reference="${id}">${marked.titles[id]}</button>`;
  });
};

// Leave parsing to the Markdown grammar, then apply the stricter display
// policy. Rejecting a valid Markdown token during parsing can make linkify
// reinterpret only a fragment of its destination as an unrelated URL.
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const href = safeLinkHref(token.attrGet("href"));
  if (!href || (env.sessionTitles && href.includes(env.sessionTitles.marker))) {
    const closing = tokens
      .slice(index + 1)
      .find((item) => item.type === "link_close");
    if (closing) closing.hidden = true;
    return "";
  }
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};
markdown.renderer.rules.table_open = () =>
  '<div class="markdown-table-scroll" role="region" aria-label="Message table" tabindex="0"><table>\n';
markdown.renderer.rules.table_close = () => "</table></div>\n";

function isInsideLink(tokens, index) {
  const boundary = tokens
    .slice(0, index)
    .findLast(
      (token) => token.type === "link_open" || token.type === "link_close",
    );
  return boundary?.type === "link_open";
}

// Remote images use the bounded preview path too: rendering a message must
// never issue an unchecked image request to an arbitrary host.
markdown.renderer.rules.image = (tokens, index, _options, env) => {
  const token = tokens[index];
  const label = markdown.utils.escapeHtml(token.content || "Image");
  if (isInsideLink(tokens, index)) return label;
  const href = safeLinkHref(token.attrGet("src"));
  if (!href || (env.sessionTitles && href.includes(env.sessionTitles.marker))) return label;
  return `<a href="${markdown.utils.escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
};

function messageSource(raw) {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

export function renderMarkdown(raw, references) {
  const text = messageSource(raw);
  const marked = markSessionTitles(text, references);
  if (!marked) return markdown.render(text);
  const rendered = markdown.render(marked.source, { sessionTitles: marked });
  // Inside code or a link, leave the escaped title inert without reparsing it.
  return rendered.replace(marked.pattern, (_, id) => marked.titles[id]);
}

function inlineLinkLabel(tokens, start) {
  const label = [];
  for (let index = start + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === "link_close") break;
    if (token.content) label.push(token.content);
  }
  return label.join("");
}

export function extractMessageLinks(raw, references) {
  const links = [];
  const seen = new Set();
  const text = messageSource(raw);
  const marked = markSessionTitles(text, references);
  const blocks = markdown.parse(marked?.source ?? text, {});
  for (const block of blocks) {
    if (block.type !== "inline") continue;
    const tokens = block.children || [];
    for (const [index, token] of tokens.entries()) {
      const isImage = token.type === "image";
      if (token.type !== "link_open" && !isImage) continue;
      if (isImage && isInsideLink(tokens, index)) continue;
      const label = isImage ? token.content : inlineLinkLabel(tokens, index);
      if (marked && label.includes(marked.marker)) continue;
      const url = parseWebSourceUrl(token.attrGet(isImage ? "src" : "href"));
      if (!url || (marked && url.href.includes(marked.marker))) continue;
      const key = new URL(url.href);
      key.hash = "";
      if (seen.has(key.href)) continue;
      seen.add(key.href);
      links.push({
        url: url.href,
        label,
      });
      if (links.length === 3) return links;
    }
  }
  return links;
}
