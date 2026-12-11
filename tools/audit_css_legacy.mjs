// 统计 app/styles.css 里「只服务 legacy 路径」（?ui=legacy）的选择器有多少行，
// 给 S5 瘦身一个可核对的口径。只读，不改文件。
import fs from 'node:fs';

const css = fs.readFileSync('app/styles.css', 'utf8');
const lines = css.split(/\r?\n/);

// 这些选择器在 kit 路径下已不再被渲染（元素只在 legacy 出现）
const LEGACY_HINTS = [
  '.db-card', '.db-cta', '.db-wide-btn', '.db-sub', '.db-title',
  '.rep-stats .cell', '.rep-stats .k', '.rep-stats .v',
  '.rep-trades .row', '.rep-trades .up', '.rep-trades .down',
  '#ttModal', '.tt-modal', '.ttm-'
];

let inBlock = 0, legacyLines = 0, legacyRules = 0, totalRules = 0;
const hits = new Map();

const isRuleStart = (t) => /\{/.test(t) && !/^\s*@/.test(t);
const isAtStart = (t) => /^\s*@/.test(t);

for (let i = 0; i < lines.length; i++) {
  const raw = lines[i];
  const t = raw.trim();
  if (!t || t.startsWith('/*') || t.startsWith('*')) continue;

  if (inBlock === 0 && (isRuleStart(t) || isAtStart(t))) {
    totalRules += 1;
    const sel = t.slice(0, t.indexOf('{')).trim() || t;
    const legacy = LEGACY_HINTS.some(h => sel.includes(h));
    if (legacy) {
      legacyRules += 1;
      for (const h of LEGACY_HINTS) if (sel.includes(h)) hits.set(h, (hits.get(h) || 0) + 1);
    }
    // 记这一条规则的起始行，跨行直到配平
    let depth = 0;
    for (let j = i; j < lines.length; j++) {
      const L = lines[j];
      depth += (L.match(/\{/g) || []).length;
      depth -= (L.match(/\}/g) || []).length;
      if (legacy) legacyLines += 1;
      if (depth === 0) { i = j; break; }
    }
  }
}

const out = {
  cssLines: lines.length,
  rules: totalRules,
  legacyRules,
  legacyLines,
  sharePct: +(legacyLines / lines.length * 100).toFixed(1),
  byHint: Object.fromEntries([...hits].sort((a, b) => b[1] - a[1]))
};
console.log(JSON.stringify(out, null, 2));
