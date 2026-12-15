const SHORTCUTS = [
  ['空格', '播放 / 暂停回放'],
  ['← / →', '回放回退 / 前进一根'],
  ['R / Shift+R', '设为起点 / 随机起点'],
  ['Ctrl+S', '保存配置'],
  ['Alt+T', '选择趋势线工具'],
  ['Esc', '关闭当前面板 / 取消选择'],
  ['?', '打开 / 关闭快捷键表']
];

export const shortcutRows = SHORTCUTS.map(([key, action]) => `<tr><td>${key}</td><td>${action}</td></tr>`).join('');
