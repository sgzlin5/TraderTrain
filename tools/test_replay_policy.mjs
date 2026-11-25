// replayPolicy 的离线自检：`node tools/test_replay_policy.mjs`。
// 追赶策略是回放/实时链路上最容易出「重复推同一批根」「该整窗重载却还在增量」的地方，
// 这里把每条分支钉死；改 app/src/replayPolicy.js 之后必须重跑。
import {
  decideCatchUp, CATCHUP_MIN_INTERVAL_MS, CATCHUP_FULL_RELOAD_BARS, BAR_MS
} from '../app/src/replayPolicy.js';

let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { console.log(`ok   ${name}${extra ? ' ' + extra : ''}`); return; }
  fail++;
  console.log(`FAIL ${name}${extra ? ' ' + extra : ''}`);
};

const now = 1_800_000_000_000;
const bar = 60_000;
const tailAt = (n) => now - n * bar;

ok('constants', CATCHUP_MIN_INTERVAL_MS === 3000 && CATCHUP_FULL_RELOAD_BARS === 120 && BAR_MS === 60000);

ok('throttled', decideCatchUp({ now, lastAt: now - 1000, tailTs: tailAt(5) }).reason === 'throttled');
ok('throttle expires', decideCatchUp({ now, lastAt: now - 3001, tailTs: tailAt(5) }).action === 'incremental');

ok('no chart', decideCatchUp({ now, hasChart: false, tailTs: tailAt(5) }).reason === 'no-chart');
ok('replaying', decideCatchUp({ now, replaying: true, tailTs: tailAt(5) }).reason === 'replaying');
ok('no tail', decideCatchUp({ now, tailTs: null }).reason === 'no-tail');
ok('ahead of newest', decideCatchUp({ now, newestTs: now - 10 * bar, tailTs: now }).reason === 'ahead');

const inc = decideCatchUp({ now, newestTs: now, tailTs: tailAt(30) });
ok('incremental 30 behind', inc.action === 'incremental' && inc.behindBars === 30 && inc.need === 32, JSON.stringify(inc));

const edge = decideCatchUp({ now, newestTs: now, tailTs: tailAt(CATCHUP_FULL_RELOAD_BARS) });
ok('120 仍走增量', edge.action === 'incremental' && edge.need === 122);

const full = decideCatchUp({ now, newestTs: now, tailTs: tailAt(CATCHUP_FULL_RELOAD_BARS + 1) });
ok('121 整窗重载', full.action === 'full' && full.behindBars === 121);
ok('重载锚点不超过 now', full.at === Math.min(now, now + bar));
ok('重载锚点 = newest+1根', decideCatchUp({ now, newestTs: now - 500 * bar, tailTs: now - 900 * bar }).at === now - 499 * bar);

ok('缺 newestTs 时用 now', decideCatchUp({ now, tailTs: now - 5 * bar }).behindBars === 5);

console.log(fail ? `\n${fail} FAILED` : '\nALL OK');
process.exit(fail ? 1 : 0);