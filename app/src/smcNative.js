// SMC 结构 → Vela native 原语（boxes / lines / labels）
// 背景：SMC_* 指标原先只发一条透明锚 series，真正的框/线/标签交给 host 自绘层
// （setLayer + registerRendererLayer）。R14 结案后确认 Vela 0.9.3 的非 series 原语
// 在 native 实例里能稳定渲染，于是改由指标自己 emit —— 少一层事件驱动的重算，
// 也省掉自绘层那套坐标手工映射（timeToX / scale+bounds 算 Y）。
//
// 输入是 smcPayloadToItems() 产出的中性 items（与自绘层共用同一份几何）：
//   { t: 'box',  x1, y1, x2, y2, bg, border }
//   { t: 'line', x1, y1, x2, y2, color, dash, w }
//   { t: 'tag',  x, y, text, color }
// 输出是 DrawingBox[] / DrawingLine[] / DrawingLabel[]，坐标一律 bar_time + price。

const MAX_BOXES = 120;
const MAX_LINES = 160;
const MAX_LABELS = 60;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** 颜色兜底：bg 允许 transparent / rgba()，Vela 只要求是合法 CSS 颜色串 */
const color = (v, dflt) => (typeof v === 'string' && v.trim() ? v : dflt);

export function itemsToPrimitives(items, opts = {}) {
  const paneId = opts.paneId || 'price';
  const boxes = [];
  const lines = [];
  const labels = [];

  for (const it of items || []) {
    if (!it) continue;
    if (it.t === 'box') {
      if (boxes.length >= MAX_BOXES) continue;
      if (!fin(it.x1) || !fin(it.x2) || !fin(it.y1) || !fin(it.y2)) continue;
      if (!(it.x2 > it.x1)) continue;                       // 退化成一条竖线/倒置的框不画
      boxes.push({
        id: `smc-b${boxes.length}`,
        paneId,
        xloc: 'bar_time',
        left: it.x1,
        right: it.x2,
        top: it.y1,                                          // items 里 y1 已是上边界（smcPayloadToItems 取过 max）
        bottom: it.y2,
        extend: 'none',
        bgColor: color(it.bg, 'rgba(120,140,170,.10)'),
        borderColor: color(it.border, 'rgba(120,140,170,.45)'),
        borderWidth: 1,
        borderStyle: 'solid',
        text: '',
        textColor: '#cdd8e6',
        textSize: 'normal',
        hAlign: 'center',
        vAlign: 'center',
        wrap: false,
        fontFamily: 'inherit',
        bold: false,
        italic: false,
      });
    } else if (it.t === 'line') {
      if (lines.length >= MAX_LINES) continue;
      if (!fin(it.x1) || !fin(it.x2) || !fin(it.y1) || !fin(it.y2)) continue;
      lines.push({
        id: `smc-l${lines.length}`,
        paneId,
        xloc: 'bar_time',
        x1: it.x1,
        y1: it.y1,
        x2: it.x2,
        y2: it.y2,
        extend: 'none',
        color: color(it.color, 'rgba(205,218,230,.7)'),
        invisible: false,
        width: fin(it.w) ? it.w : 1,
        style: Array.isArray(it.dash) ? 'dashed' : 'solid',
        arrowLeft: false,
        arrowRight: false,
        overlay: true,
      });
    } else if (it.t === 'tag') {
      if (labels.length >= MAX_LABELS) continue;
      if (!fin(it.x) || !fin(it.y)) continue;
      labels.push({
        id: `smc-t${labels.length}`,
        paneId,
        xloc: 'bar_time',
        x: it.x,
        y: it.y,
        yloc: 'price',
        text: String(it.text ?? ''),
        style: 'label_left',                                 // 左尖角气泡：朝向价格线
        color: color(it.color, 'rgba(95,227,192,.9)'),
        textColor: '#0b0e13',
        size: 'small',
        textAlign: 'center',
        fontFamily: 'inherit',
        bold: false,
        italic: false,
        noFill: false,
        overlay: true,
      });
    }
  }

  return { boxes, lines, labels };
}
