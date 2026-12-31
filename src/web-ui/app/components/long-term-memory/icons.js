const MEMORY_ICONS = Object.freeze({
  selected: '<circle cx="12" cy="12" r="9"></circle><path d="m8 12 3 3 5-6"></path>',
  unselected: '<circle cx="12" cy="12" r="9"></circle>',
  settings: '<path d="M3 7h5m4 0h9M3 17h9m4 0h5"></path><circle cx="10" cy="7" r="2"></circle><circle cx="14" cy="17" r="2"></circle>',
  next: '<path d="m9 6 6 6-6 6"></path>',
  previous: '<path d="m15 6-6 6 6 6"></path>',
  submit: '<path d="M20 5v7a2 2 0 0 1-2 2H4m5 5-5-5 5-5"></path>',
  computer: '<rect x="3" y="4" width="18" height="13" rx="2"></rect><path d="M12 17v3m-4 0h8"></path>',
  chat: '<path d="M21 11.5a9 9 0 0 1-13 8L3 21l1.5-5a9 9 0 1 1 16.5-4.5Z"></path>',
  conversation: '<path d="M14 3H5a2 2 0 0 0-2 2v12l4-4h7a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Zm6 5h1v13l-4-4h-6"></path>',
  api: '<path d="m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"></path>',
  tag: '<path d="M10 3 6 21M18 3l-4 18M4 9h17M3 15h17"></path>',
  add: '<path d="M12 5v14M5 12h14"></path>',
  close: '<path d="m6 6 12 12M18 6 6 18"></path>',
  delete: '<path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"></path>',
  edit: '<path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z"></path>',
  expand: '<path d="m7 10 5 5 5-5"></path>',
  refresh:
    '<path d="M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5"></path>',
  search: '<circle cx="11" cy="11" r="7"></circle><path d="m20 20-4-4"></path>',
});

export function renderMemoryIcon(name) {
  const paths = MEMORY_ICONS[name];
  if (!paths) return "";
  return `<svg class="memory-icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
}
