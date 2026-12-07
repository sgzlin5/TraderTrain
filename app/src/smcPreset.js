// The only SMC preset shown to new users. Legacy native types remain registered
// so saved charts from earlier versions can still be read.
export const LUX_SMC_ID = 'LUX_SMC';

export async function loadLuxSmc(fetcher = globalThis.fetch) {
  const url = new URL('../fixtures/luxalgo-smart-money-concepts.pine', import.meta.url);
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`LuxAlgo SMC 源码读取失败（${response.status || 'unknown'}）`);
  const src = await response.text();
  if (!/CC BY-NC-SA 4\.0/.test(src) || !/LuxAlgo/.test(src)) {
    throw new Error('LuxAlgo SMC 源码缺少原始授权与署名');
  }
  return { id: LUX_SMC_ID, name: 'Smart Money Concepts (LuxAlgo 原版)', src, overlay: true };
}
