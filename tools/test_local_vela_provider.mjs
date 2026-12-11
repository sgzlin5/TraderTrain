import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalVelaProvider } from '../app/src/localVelaProvider.js';

const m = 60000;
const profile = { id: 'gold-local', symbol: 'XAUUSD', first: m, last: 10 * m, zeroVolume: true };
const bars = Array.from({ length: 10 }, (_, i) => ({ timestamp: (i + 1) * m, open: i, high: i + 2, low: i - 1, close: i + 1, volume: 0 }));
function sourceFactory() {
  const take = (to, n) => bars.filter(b => b.timestamp <= to).slice(-n);
  return { frame1m: async (to, n) => take(to, n), frame: async (to, span, n) => { assert.equal(span, 300000); return take(to, n); } };
}

test('local profiles have unique identities and bounded candle requests', async () => {
  const provider = new LocalVelaProvider([profile], { sourceFactory, maxBars: 3 });
  assert.deepEqual((await provider.listSymbols()).map(x => x.ticker), ['gold-local']);
  assert.equal((await provider.getSymbolInfo('gold-local')).volume, false);
  const got = await provider.getBars('gold-local', '1', { from: 6 * m, to: 8 * m, limit: 100 });
  assert.deepEqual(got.map(b => b.time), [6 * m, 7 * m, 8 * m]);
  assert.equal(got[0].close, bars[5].close);
  assert.deepEqual(await provider.getBars('gold-local', '1', { from: 9 * m, to: 8 * m }), []);
});

test('local provider rejects invalid identities and unsupported data requests', async () => {
  assert.throws(() => new LocalVelaProvider([profile, profile]), /duplicate/);
  const provider = new LocalVelaProvider([profile], { sourceFactory });
  await assert.rejects(provider.getBars('missing', '1'), /unknown/);
  await assert.rejects(provider.getBars(profile.id, '1S'), /unsupported/);
  await assert.rejects(provider.getBars(profile.id, '1', { limit: -1 }), /invalid/);
  assert.equal((await provider.getBars(profile.id, '5', { to: 8 * m, limit: 1 }))[0].time, 8 * m);
});

test('source cache evicts old profiles to bound retained year caches', async () => {
  const profiles = [profile, { ...profile, id: 'b' }, { ...profile, id: 'c' }];
  const created = [];
  const provider = new LocalVelaProvider(profiles, { sourceFactory: p => { created.push(p.id); return sourceFactory(); } });
  for (const ticker of ['gold-local', 'b', 'c', 'gold-local']) await provider.getBars(ticker, '1', { limit: 1 });
  assert.deepEqual(created, ['gold-local', 'b', 'c', 'gold-local']);
});
