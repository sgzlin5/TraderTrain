import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { canonicalSnapshotId, validateDailyQuestion } from '../app/src/dailyChallenge.js';
import { initI18n } from '../app/src/i18n.js';
await initI18n();

const digestImpl = async bytes => createHash('sha256').update(Buffer.from(bytes)).digest();
const sha256 = data => createHash('sha256').update(data).digest('hex');
const manifest = JSON.parse(fs.readFileSync(new URL('../data/manifest.json', import.meta.url), 'utf8'));
const ES = manifest.profiles.find(p => p.id === 'ES-1m');
const SNAPSHOT_ID = 'c38555cdc10ca7d8ca3b84fc9a88e98929ad226e993b5db25099e6befad60672';

test('canonical snapshot id matches server calendar builder', async () => {
  const id = await canonicalSnapshotId(manifest, { digestImpl });
  assert.equal(id, SNAPSHOT_ID);
});

function fixture() {
  const buf = new TextEncoder().encode('fake-chunk-bytes').buffer;
  const year = String(ES.chunks[0].year);
  const dataSha = sha256(Buffer.from(buf));
  const question = {
    issueDay: '2026-12-16', questionVersion: 1, symbol: 'ES', profileId: 'ES-1m',
    tradeDay: '2024-06-03', startTs: 1717416600000, endTs: 1717440000000,
    year, dataSha, snapshotId: SNAPSHOT_ID, openMin: 570, closeMin: 960,
  };
  const profile = {
    id: 'ES-1m', symbol: 'ES', first: 1000000000000, last: 1900000000000,
    chunks: [{ year, key: 'key-1', sha256: ES.chunks[0].sha256 }],
  };
  return { buf, question, profile, opts: {
    manifest, profiles: [profile], issueDay: '2026-12-16',
    getChunkImpl: async () => buf, digestImpl,
  } };
}

test('validateDailyQuestion accepts a matching question and returns launch plan', async () => {
  const { question, profile, opts } = fixture();
  const out = await validateDailyQuestion(question, opts);
  assert.equal(out.profile.id, profile.id);
  assert.equal(out.challenge.day, '2024-06-03');
  assert.equal(out.challenge.issueDay, '2026-12-16');
  assert.equal(out.challenge.startTs, question.startTs);
  assert.equal(out.challenge.dataSha, question.dataSha);
  assert.equal(out.challenge.snapshotId, SNAPSHOT_ID);
});

test('validateDailyQuestion rejects wrong sha / snapshot / coverage / profile', async () => {
  const { question, opts } = fixture();
  await assert.rejects(() => validateDailyQuestion({ ...question, dataSha: 'f'.repeat(64) }, opts), /不一致/);
  await assert.rejects(() => validateDailyQuestion({ ...question, snapshotId: 'f'.repeat(64) }, opts), /快照/);
  await assert.rejects(() => validateDailyQuestion(question, { ...opts, profiles: [] }), /缺少 ES/);
  await assert.rejects(() => validateDailyQuestion(question, {
    ...opts, profiles: [{ ...opts.profiles[0], last: question.endTs - 1 }],
  }), /未覆盖/);
  await assert.rejects(() => validateDailyQuestion({ ...question, issueDay: '2026-12-15' }, opts), /日期/);
  await assert.rejects(() => validateDailyQuestion({ ...question, symbol: 'XAUUSD', profileId: 'XAUUSD-1m' }, opts), /品种/);
});

test('fetchDailyStatus and claimDailyAttempt surface one-attempt rule', async () => {
  const { fetchDailyStatus, claimDailyAttempt } = await import('../app/src/dailyChallenge.js');
  const attempt = { attemptId: 'attempt', issueDay: '2026-12-16', questionVersion: 1 };
  let attempted = false;
  const fetchImpl = async (url, opts) => {
    if (url === '/api/cloud/daily-status') {
      return { ok: true, status: 200, json: async () => ({ ok: true, issueDay: '2026-12-16', attempted }) };
    }
    if (url === '/api/cloud/daily-start' && opts?.method === 'POST') {
      assert.deepEqual(JSON.parse(opts.body), attempt);
      if (attempted) return { ok: false, status: 409, json: async () => ({ ok: false, error: 'daily_already_played', message: '今日挑战已挑战过，明天再来' }) };
      attempted = true;
      return { ok: true, status: 200, json: async () => ({ ok: true, attempted: true, startedAt: 123 }) };
    }
    throw new Error('unexpected ' + url);
  };
  assert.equal((await fetchDailyStatus({ fetchImpl })).attempted, false);
  assert.equal((await claimDailyAttempt({ ...attempt, fetchImpl })).attempted, true);
  assert.equal((await fetchDailyStatus({ fetchImpl })).attempted, true);
  await assert.rejects(() => claimDailyAttempt({ ...attempt, fetchImpl }), err => err.code === 'daily_already_played');
});
