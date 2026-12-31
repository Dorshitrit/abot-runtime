function outline(body) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

// Same marks as the account tiles on Home, without loading plugin UI assets.
export const gmail = `<svg aria-hidden="true" viewBox="0 0 132 100">
  <path fill="#4285f4" d="M9 100h21V49L0 26.5V91a9 9 0 0 0 9 9Z"/>
  <path fill="#34a853" d="M102 100h21a9 9 0 0 0 9-9V26.5L102 49Z"/>
  <path fill="#fbbc04" d="M102 10v39l30-22.5v-12c0-11.1-12.7-17.5-21.6-10.8Z"/>
  <path fill="#ea4335" d="M30 49V10l36 27 36-27v39L66 76Z"/>
  <path fill="#c5221f" d="M0 14.5v12L30 49V10l-8.4-6.3C12.7-3 0 3.4 0 14.5Z"/>
</svg>`;
export const calendar = `<svg aria-hidden="true" viewBox="0 0 40 40">
  <rect x="1" y="1" width="38" height="38" rx="5" fill="#4285f4"/>
  <path fill="#fff" d="M9 9h22v22H9z"/>
  <path fill="#34a853" d="M9 31h22v8H9z"/>
  <path fill="#fbbc04" d="M31 9h8v22h-8z"/>
  <path fill="#ea4335" d="M31 31h8l-8 8z"/>
  <path fill="none" stroke="#1a73e8" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" d="M13.5 16a3.4 3.4 0 0 1 6.3 1.5c0 1.6-1.4 2.7-3.3 2.7 2 0 3.6 1.1 3.6 3a3.6 3.6 0 0 1-6.8 1.5M23 16.5l3.1-2v12"/>
</svg>`;

export const generic = outline(
  '<path d="M9 8V3m6 5V3M5 8h14m-2 0v5a5 5 0 0 1-10 0V8m5 10v3"/>',
);
export const terminal = outline(
  '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m7 8 4 4-4 4m6 0h4"/>',
);
export const folderSearch = outline(
  '<path d="M9 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v3"/><circle cx="15" cy="15" r="4"/><path d="m18 18 4 4"/>',
);
export const book = outline(
  '<path d="M12 5v16m0-16C8 2 4 3 2 4v15c3-1 6-1 10 2 4-3 7-3 10-2V4c-2-1-6-2-10 1Z"/>',
);
export const monitor = outline(
  '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-4 0h8"/>',
);
export const globe = outline(
  '<circle cx="12" cy="12" r="10"/><ellipse cx="12" cy="12" rx="4" ry="10"/><path d="M2 12h20"/>',
);
