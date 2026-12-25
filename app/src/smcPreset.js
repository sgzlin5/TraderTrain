// Official LuxAlgo Pine presets shown in the SMC category. Legacy native types
// remain registered so saved charts from earlier versions can still be read.
import { t as tr } from './i18n.js';

export const LUX_SMC_ID = 'LUX_SMC';
export const LUX_ICT_CONCEPTS_ID = 'LUX_ICT_CONCEPTS';
export const LUX_ICT_UNICORN_ID = 'LUX_ICT_UNICORN';

export const SMC_PRESETS = [
  { id: LUX_SMC_ID, get label() { return tr('smcPreset.smc.label'); },
    get name() { return tr('smcPreset.smc.name'); }, file: 'luxalgo-smart-money-concepts.pine',
    get desc() { return tr('smcPreset.smc.desc'); }, rate: 4.5 },
  { id: LUX_ICT_CONCEPTS_ID, get label() { return tr('smcPreset.ict-concepts.label'); },
    get name() { return tr('smcPreset.ict-concepts.name'); }, file: 'luxalgo-ict-concepts.pine',
    get desc() { return tr('smcPreset.ict-concepts.desc'); }, rate: 4.5 },
  { id: LUX_ICT_UNICORN_ID, get label() { return tr('smcPreset.ict-unicorn.label'); },
    get name() { return tr('smcPreset.ict-unicorn.name'); }, file: 'luxalgo-ict-unicorn-model.pine',
    get desc() { return tr('smcPreset.ict-unicorn.desc'); }, rate: 4.5 }
];

export const SMC_PRESET_BY_ID = Object.fromEntries(SMC_PRESETS.map(preset => [preset.id, preset]));

export async function loadSmcPreset(id, fetcher = globalThis.fetch) {
  const preset = SMC_PRESET_BY_ID[id];
  if (!preset) throw new Error(tr('smcPreset.err.unknown', { id }));
  const url = new URL(`../fixtures/${preset.file}`, import.meta.url);
  const response = await fetcher(url);
  if (!response.ok) throw new Error(tr('smcPreset.err.loadFailed', { name: preset.name, status: response.status || 'unknown' }));
  const src = await response.text();
  if (!/CC BY-NC-SA 4\.0/.test(src) || !/LuxAlgo/.test(src)) {
    throw new Error(tr('smcPreset.err.license', { name: preset.name }));
  }
  return { id: preset.id, name: preset.name, src, overlay: true };
}

export async function loadLuxSmc(fetcher = globalThis.fetch) {
  return loadSmcPreset(LUX_SMC_ID, fetcher);
}
