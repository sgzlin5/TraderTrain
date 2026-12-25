import { t as tr } from './i18n.js';
// 主题与配色：把 CHART_THEME 翻成 Vela 认的 theme 对象（图表、指标、浮层都从这里取色）
// 历史：这里原本还装着 klinecharts 10.1.0 的 ChartApp 装配（K.init / K.dispose），
// 迁移到 Vela 后已无人引用，第 7 批收尾时删除；对应实现见 app/src/vela.js。

const MONO = 'SFMono-Regular, Consolas, "Cascadia Mono", monospace';

/** 图表配色：与 styles.css 的主题 token 一一对应 */
const CHART_THEME = {
  dark: {
    mode: 'dark',
    up: '#5fe3c0', down: '#ff6f85', flat: '#94a9bb',
    grid: 'rgba(255,255,255,.032)', hair: 'rgba(255,255,255,.09)', axis: '#6f8b9e',
    cross: '#8adeff', crossText: '#b6efff', crossBg: '#0b1a26', lastText: '#07131d',
    ind: ['#8adeff', '#ffc36b', '#b6efff', '#ff9ec4']
  },
  light: {
    mode: 'light',
    up: '#12a37c', down: '#e0505f', flat: '#7b8fa3',
    grid: 'rgba(15,35,60,.10)', hair: 'rgba(15,35,60,.14)', axis: '#6b8199',
    cross: '#1f6feb', crossText: '#1668d6', crossBg: '#ffffff', lastText: '#ffffff',
    ind: ['#1f6feb', '#d9822b', '#0f9b8e', '#c94f7c']
  },
  sky: {
    mode: 'light',
    up: '#0f8bc4', down: '#e2665f', flat: '#7b93a6',
    grid: 'rgba(12,70,110,.12)', hair: 'rgba(12,70,110,.16)', axis: '#5b7d94',
    cross: '#0b7fd4', crossText: '#0a6cbb', crossBg: '#ffffff', lastText: '#ffffff',
    ind: ['#0b7fd4', '#e08a2b', '#0f9b8e', '#c94f7c']
  },
  amber: {
    mode: 'light',
    up: '#e08a2b', down: '#2f6f9e', flat: '#9c8574',
    grid: 'rgba(120,70,20,.12)', hair: 'rgba(120,70,20,.16)', axis: '#8a6f57',
    cross: '#c96a17', crossText: '#b25e12', crossBg: '#fffdf9', lastText: '#ffffff',
    ind: ['#c96a17', '#2f6f9e', '#0f9b8e', '#b0436f']
  }
};

/** 当前主题的指标线配色（给「指标设置」里生成默认颜色用） */
export function indicatorPalette() {
  const key = currentThemeKey();
  return (CHART_THEME[key] || CHART_THEME.dark).ind;
}

export function currentThemeMode() {
  return document.documentElement.dataset.mode === 'light' ? 'light' : 'dark';
}

/** 当前主题 key（dark / light / sky / amber） */
export function currentThemeKey() {
  const k = document.documentElement.dataset.theme;
  return CHART_THEME[k] ? k : 'dark';
}

/** 生成图表样式（网格/蜡烛/坐标轴/十字光标/指标/绘图） */
export function buildChartTheme(mode = currentThemeKey()) {
  const t = CHART_THEME[mode] || CHART_THEME.dark;
  const isLight = t.mode === 'light';
  return {
    grid: {
      horizontal: { line: { color: t.grid, size: 1, style: 'dashed', dashedValue: [2, 5] },
        text: { color: t.axis, size: 11, family: MONO } },
      vertical: { line: { color: t.grid, size: 1, style: 'dashed', dashedValue: [2, 5] },
        text: { color: t.axis, size: 11, family: MONO } }
    },
    candle: {
      bar: {
        upColor: t.up, downColor: t.down, noChangeColor: t.flat,
        upBorderColor: t.up, downBorderColor: t.down, noChangeBorderColor: t.flat,
        upWickColor: t.up, downWickColor: t.down, noChangeWickColor: t.flat
      },
      tooltip: {
        showRule: 'follow_cross',
        showType: 'standard',
        rect: {
          position: 'pointer',
          color: isLight ? 'rgba(255,255,255,.97)' : 'rgba(6,14,22,.94)',
          borderColor: isLight ? 'rgba(15,35,60,.16)' : 'rgba(138,175,202,.22)',
          borderSize: 1, borderRadius: 3,
          paddingLeft: 9, paddingRight: 9, paddingTop: 7, paddingBottom: 7,
          offsetLeft: 14, offsetTop: 14
        },
        title: { show: true, color: t.crossText, size: 11, family: MONO, weight: '500' },
        legend: {
          color: isLight ? '#46617a' : '#94a9bb', size: 11, family: MONO, defaultValue: '—',
          template: ({ current }) => (current ? [
            { title: tr('chart.tooltip.open'), value: current.open != null ? current.open.toFixed(2) : '—' },
            { title: tr('chart.tooltip.high'), value: current.high != null ? current.high.toFixed(2) : '—' },
            { title: tr('chart.tooltip.low'), value: current.low != null ? current.low.toFixed(2) : '—' },
            { title: tr('chart.tooltip.close'), value: current.close != null ? current.close.toFixed(2) : '—' }
          ] : [])
        }
      },
      priceMark: {
        high: { color: t.axis, textColor: t.axis, textSize: 10, textFamily: MONO },
        low: { color: t.axis, textColor: t.axis, textSize: 10, textFamily: MONO },
        last: {
          upColor: t.up, downColor: t.down, noChangeColor: t.flat,
          line: { color: t.up, size: 1, style: 'dashed', dashedValue: [4, 4] },
          text: { color: t.lastText, size: 11, family: MONO, borderRadius: 2,
            paddingLeft: 5, paddingRight: 5, paddingTop: 3, paddingBottom: 3 }
        }
      }
    },
    xAxis: { axisLine: { color: t.hair }, tickLine: { show: false, color: t.hair },
      tickText: { color: t.axis, size: 11, family: MONO } },
    yAxis: { axisLine: { color: t.hair }, tickLine: { show: false, color: t.hair },
      tickText: { color: t.axis, size: 11, family: MONO } },
    separator: { color: t.hair },
    crosshair: {
      horizontal: {
        line: { color: t.cross, size: 1, style: 'dashed', dashedValue: [3, 3] },
        text: { backgroundColor: t.crossBg, color: t.crossText, borderColor: t.cross, size: 11, family: MONO }
      },
      vertical: {
        line: { color: t.cross, size: 1, style: 'dashed', dashedValue: [3, 3] },
        text: { backgroundColor: t.crossBg, color: t.crossText, borderColor: t.cross, size: 11, family: MONO }
      }
    },
    indicator: {
      lines: t.ind.map(color => ({ color, size: 1, style: 'solid' })),
      lastValueMark: { text: { color: isLight ? '#0d1b2a' : '#edf7fc', size: 11, family: MONO } },
      // 内核自带的指标图例（左上角那行文字）关掉：改由我们自己画的图例行显示，
      // 这样参数、每条线的值、显示/设置/移除按钮在同一行里。
      tooltip: {
        title: { show: false, showName: false, showParams: false, color: 'rgba(0,0,0,0)' },
        legend: { color: 'rgba(0,0,0,0)', size: 0, defaultValue: '' }
      }
    },
    overlay: {
      line: { color: t.cross },
      // 画图控制点：平时是细细的空心圈，选中时空心稍大一点——不要实心大圆点，会盖住 K 线
      point: {
        color: 'rgba(0,0,0,0)', borderColor: t.cross, borderSize: 1.1, radius: 2.6,
        activeColor: 'rgba(0,0,0,0)', activeBorderColor: t.cross, activeBorderSize: 1.6, activeRadius: 3.6
      },
      text: { color: t.crossText, size: 12, family: MONO }
    }
  };
}

/** 主题 key → VelaTheme（vela 分支图表内核的主题细映射，随 applyThemeMode 下发） */
export function buildVelaTheme(key) {
  const t = CHART_THEME[key] || CHART_THEME.dark;
  return {
    background: t.mode === 'light' ? '#f2f5f8' : '#0b0f14',
    textColor: t.axis,
    gridColor: t.grid,
    borderColor: t.hair,
    upColor: t.up,
    downColor: t.down,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace'
  };
}
