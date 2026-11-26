/**
 * Esc 收起栈 —— 第 7 批 7a
 *
 * 面板的开关散在 main.js 各处，关闭动作也都在各自作用域里。此前这张「按什么次序关」
 * 的表写在 wireIndSettings() 里 —— 指标设置弹窗顺手管着另外 8 个面板，加一个面板就要
 * 去改另一个面板的代码。这里把表拆出来：各面板在自己被创建的地方注册，按 Esc 时由
 * 这里按注册顺序问「你开着吗」，第一个开着的被关掉。
 *
 * 顺序即注册顺序（先注册的先关），调用方不要依赖字面量排序。
 */

/** 可收起的面板：[{ key, isOpen, close }] */
const panels = [];
let installed = false;
let ignore = () => false;

/** 注册一个可被 Esc 收起的面板。key 只用于调试，人眼能对上就行。
 *  同一个 key 重复注册时原地替换 —— 面板的绑定函数可能被重新 wire，不应该在栈里叠两份。 */
export function registerClose(key, isOpen, close) {
  const i = panels.findIndex((p) => p.key === key);
  if (i >= 0) panels[i] = { key, isOpen, close };
  else panels.push({ key, isOpen, close });
}

/** 装一次监听。shouldIgnore() 为真时整轮跳过（输入框自己吃 Esc、画图正在取消等）。 */
export function installEscape(shouldIgnore) {
  if (installed) return;
  installed = true;
  if (typeof shouldIgnore === 'function') ignore = shouldIgnore;
  // 捕获阶段 + window：图表库自己在 document 上也有 keydown，冒泡阶段容易被 stopPropagation 吃掉
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.code !== 'Escape') return;
    try { if (ignore()) return; } catch { return; }
    const hit = panels.find((p) => { try { return p.isOpen(); } catch { return false; } });
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    try { hit.close(); } catch {}
  }, true);
}

/** 测试/调试用：当前注册了哪些 key */
export function closeKeys() {
  return panels.map((p) => p.key);
}
