// One registry of the app's SVG drawings, each drawn once (an earlier pass
// had the chevron pasted 9 times, the cross 7…).
// Names follow the mockups' ic('…') set (e2e/mockups/*.html).
// Only the drawing lives here: presentation stays at the call site, so two
// places that draw the same path with different weights keep their own.
export const ICONS = {
  // a circular arrow: regenerate an answer
  again: '<path d="M3 12a9 9 0 1 0 2.8-6.5"/><path d="M3 4v5h5"/>',
  bin: '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13M10 11v5M14 11v5"/>',
  book: '<path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v17.5a2.5 2.5 0 0 1-2.5 2.5H5V4.5Z"/><path d="M8.5 7.5H15M8.5 11.5H15"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  'chevron-down': '<path d="m6 9.5 6 6 6-6"/>',
  'chevron-left': '<path d="M15 5l-7 7 7 7"/>',
  'chevron-right': '<path d="M9 5l7 7-7 7"/>',
  // the same "›", shorter: the pick and foldable-line triggers
  'chevron-right-sm': '<path d="m9 6 6 6-6 6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  // a tray and a down arrow: export (the mockup's `down`)
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14"/>',
  edit: '<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17v3Z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/>',
  fold: '<path d="M4 9h16M4 15h16M12 2v4M9.5 4 12 6.5 14.5 4M12 22v-4M9.5 20l2.5-2.5 2.5 2.5"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5M12 8v4.5l3 2"/>',
  // the domino mask of a confidential conversation, filled not stroked:
  // its call site passes fill/stroke/fill-rule to the <svg>.
  mask: '<path d="M1.8 7.4c3.3-1.9 7-1.8 10.2.3 3.2-2.1 6.9-2.2 10.2-.3.6 5.7-1.7 9.8-5.5 9.8-2.5 0-3.3-2.7-4.7-2.7s-2.2 2.7-4.7 2.7c-3.8 0-6.1-4.1-5.5-9.8ZM4.7 10.9c1.1 2 3.9 2.5 5.7.8-1.2-2.1-4-2.5-5.7-.8ZM19.3 10.9c-1.1 2-3.9 2.5-5.7.8 1.2-2.1 4-2.5 5.7-.8Z"/>',
  moon: '<path d="M20.4 14.2A8.5 8.5 0 1 1 9.8 3.6a7 7 0 0 0 10.6 10.6Z"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9.5 4v16"/>',
  pencil: '<path d="m4 20 1-4L16.5 4.5a2 2 0 0 1 3 3L8 19l-4 1Z"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  // a tray and a down arrow, one unit shorter: keep a conversation
  save: '<path d="M12 4v10M8 10.5l4 4 4-4M5 19.5h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.4M12 19.1v2.4M4.6 4.6l1.7 1.7M17.7 17.7l1.7 1.7M2.5 12h2.4M19.1 12h2.4M4.6 19.4l1.7-1.7M17.7 6.3l1.7-1.7"/>',
  sync: '<path d="M20 11A8 8 0 0 0 6 6.3L4 8.5M4 13a8 8 0 0 0 14 4.7l2-2.2"/><path d="M4 4v4.5h4.5M20 20v-4.5h-4.5"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3Z"/>',
} as const

export type IconName = keyof typeof ICONS