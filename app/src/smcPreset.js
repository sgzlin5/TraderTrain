// Official LuxAlgo Pine presets shown in the SMC category. Legacy native types
// remain registered so saved charts from earlier versions can still be read.
export const LUX_SMC_ID = 'LUX_SMC';
export const LUX_ICT_CONCEPTS_ID = 'LUX_ICT_CONCEPTS';
export const LUX_ICT_UNICORN_ID = 'LUX_ICT_UNICORN';

export const SMC_PRESETS = [
  { id: LUX_SMC_ID, label: 'Smart Money Concepts (LuxAlgo 原版)',
    name: 'Smart Money Concepts (LuxAlgo 原版)', file: 'luxalgo-smart-money-concepts.pine',
    desc: 'LuxAlgo 官方公开的 Pine v6 脚本 · BOS / CHoCH / OB / FVG', rate: 4.5 },
  { id: LUX_ICT_CONCEPTS_ID, label: 'ICT Concepts (LuxAlgo 原版)',
    name: 'ICT Concepts (LuxAlgo 原版)', file: 'luxalgo-ict-concepts.pine',
    desc: 'LuxAlgo 官方公开的 Pine v6 脚本 · 市场结构偏移 / 流动性 / 订单块', rate: 4.5 },
  { id: LUX_ICT_UNICORN_ID, label: 'ICT Unicorn Model (LuxAlgo 原版)',
    name: 'ICT Unicorn Model (LuxAlgo 原版)', file: 'luxalgo-ict-unicorn-model.pine',
    desc: 'LuxAlgo 官方公开的 Pine v6 脚本 · 独角兽模型 / FVG / 目标区', rate: 4.5 }
];

export const SMC_PRESET_BY_ID = Object.fromEntries(SMC_PRESETS.map(preset => [preset.id, preset]));

export async function loadSmcPreset(id, fetcher = globalThis.fetch) {
  const preset = SMC_PRESET_BY_ID[id];
  if (!preset) throw new Error(`未知的 SMC 指标：${id}`);
  const url = new URL(`../fixtures/${preset.file}`, import.meta.url);
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${preset.name} 源码读取失败（${response.status || 'unknown'}）`);
  const src = await response.text();
  if (!/CC BY-NC-SA 4\.0/.test(src) || !/LuxAlgo/.test(src)) {
    throw new Error(`${preset.name} 源码缺少原始授权与署名`);
  }
  return { id: preset.id, name: preset.name, src, overlay: true };
}

export async function loadLuxSmc(fetcher = globalThis.fetch) {
  return loadSmcPreset(LUX_SMC_ID, fetcher);
}
