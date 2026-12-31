import { renderChatgptLogo } from "./chatgpt-accounts/sign-in-button.js";

function glyph(path) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65"
    stroke-linejoin="round" stroke-linecap="round"><path d="${path}"></path></svg>`;
}

// Monochrome llama.cpp mark from https://github.com/ggml-org/llama-brand
const llama = `<svg viewBox="0 0 600 600" fill="none" xmlns="http://www.w3.org/2000/svg">
<path d="M600 392L504.249 558L504.137 557.929C487.252 584.069 458.193 600 426.864 600H120L240 392H600Z" fill="currentColor"></path>
<path d="M240 392H0L199.602 46.0254C216.032 17.5463 246.411 3.25756e-05 279.29 0H466.154L240 392Z" fill="currentColor"></path>
</svg>`;
const icons = new Map([
  ["ollama", glyph("M4 20v-5.5c0-2 1.2-3.6 3-4V4L9 2l2.7 4H15l2.8 2.5-1.4 3.2-4.6.4-.2 6.6M8 20v-4M14.5 8h.1M4 15l-2-1.3M17 17h5m-5 3h3")],
  ["llamacpp", llama],
  ["openai", glyph("M8 3H6q-1 0-1 2v4q0 3-3 3 3 0 3 3v4q0 2 2 2h1m8-18h2q1 0 1 2v4q0 3 3 3-3 0-3 3v4q0 2-2 2h-1M10 15l4-6")],
  ["anthropic", glyph("M3 21 16 8m-10 9-1-6 8-8c5-4 11 2 7 7l-3 3h-4m2 2-3 3-6-1")],
  ["openai-chatgpt", `<span class="chatgpt-provider-logo">${renderChatgptLogo()}</span>`],
]);
const generic = glyph("M9 8V3m6 5V3M5 8h14m-2 0v5a5 5 0 0 1-10 0V8m5 10v3");

export function renderProviderIcon(type) {
  return `<span class="model-provider-icon" aria-hidden="true">${icons.get(type) ?? generic}</span>`;
}
