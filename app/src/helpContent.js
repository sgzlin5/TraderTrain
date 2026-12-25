import { t as tr } from './i18n.js';

const shortcuts = () => [
  ['␣', tr('help.shortcut.play')],
  ['← / →', tr('help.shortcut.step')],
  ['R / Shift+R', tr('help.shortcut.start')],
  ['Ctrl+S', tr('help.shortcut.save')],
  ['Alt+T', tr('help.shortcut.trend')],
  ['Esc', tr('help.shortcut.esc')],
  ['?', tr('help.shortcut.help')]
];

export const shortcutRows = () => shortcuts().map(([key, action]) => `<tr><td>${key}</td><td>${action}</td></tr>`).join('');
