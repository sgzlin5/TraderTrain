import { SessionStore } from './session.js';
import { kvSet } from './db.js';
import { BarSource } from './source.js';
import { FuturesTrade } from './futuresTrade.js';
import { TradeSim } from './trade.js';
import { pfContractFor, pfEasternTime, pfSymbolSupported } from './propFirm.js';
import { etAt, normalizeReplayCfg, randomReplayDay } from './replayModes.js';

const wallTime = ts => {
  const p = pfEasternTime(ts);
  return `${p.day}T${String(Math.floor(p.minutes / 60)).padStart(2, '0')}:${String(p.minutes % 60).padStart(2, '0')}`;
};
const byId = (root, id) => root.querySelector(`#${id}`);

export function createBacktestDialog(profiles) {
  const dialog = document.createElement('dialog');
  dialog.className = 'db-new-dialog';
  dialog.setAttribute('aria-labelledby', 'newRunTitle');
  dialog.innerHTML = `<form id="newRunForm">
    <header class="db-new-head"><div><h2 id="newRunTitle">新建回测会话</h2><p>设置行情与账户，开始一段新的回测。</p></div><button type="button" id="newRunClose" class="db-new-close" aria-label="关闭">×</button></header>
    <div class="db-new-fields">
      <label>名称<input id="newRunName" maxlength="80" placeholder="未命名回测"></label>
      <label><span>策略标签（可选）</span><input id="newRunTag" maxlength="80" placeholder="例如：开盘突破、ICT 猎杀、PA 回踩"></label>
      <div class="db-new-grid"><label>回放方式<select id="newRunMode"><option value="continuous">连续回放</option><option value="session">固定时段</option><option value="random">随机交易日</option></select></label>
      <label>行情合约<select id="newRunSymbol"></select></label></div>
      <div class="db-new-grid" id="newRunHours" hidden><label>时段开始（ET）<input id="newRunHourStart" type="time" value="09:30"></label><label>时段结束（ET）<input id="newRunHourEnd" type="time" value="16:00"></label></div>
      <label class="db-new-micro"><input id="newRunMicro" type="checkbox"><span><strong>Micro 微型合约</strong><small id="newRunContractInfo"></small></span></label>
      <label id="newRunStartField">回放起点（纽约时间 ET）<input id="newRunStart" type="datetime-local" required><small id="newRunRange"></small></label>
      <p id="newRunDayHint" class="db-sub" hidden>从本地行情抽取一个交易日，在所选时段结束时结算。</p>
      <div class="db-new-grid"><label>初始资金（美元）<input id="newRunCapital" type="number" min="0.01" step="0.01" value="100000" required></label>
      <label>手续费（美元 / 手 / 单边）<input id="newRunFee" type="number" min="0" step="0.01" value="0" required></label></div>
      <p id="newRunError" class="db-new-error" role="alert" hidden></p>
    </div><footer class="db-new-actions"><button type="button" id="newRunCancel">取消</button><button type="submit" id="newRunSubmit">创建并开始</button></footer>
  </form>`;
  document.body.append(dialog);
  const get = id => byId(dialog, id), form = get('newRunForm'), select = get('newRunSymbol');
  const available = profiles.filter(p => Number.isFinite(p.first) && Number.isFinite(p.last) && p.last > p.first);
  for (const p of available) {
    const opt = document.createElement('option'); opt.value = p.id;
    opt.textContent = p.symbol === 'XAUUSD' ? 'XAUUSD（GC 行情代理）' : p.symbol;
    select.append(opt);
  }
  if (!available.length) { const opt = document.createElement('option'); opt.textContent = '暂无可用行情'; select.append(opt); select.disabled = true; get('newRunSubmit').disabled = true; }
  const current = () => available.find(p => p.id === select.value);
  const sync = async () => {
    const p = current(), supported = p && pfSymbolSupported(p.symbol);
    get('newRunMicro').disabled = !supported;
    if (!supported) get('newRunMicro').checked = false;
    get('newRunFee').disabled = !supported;
    const c = supported ? pfContractFor(p.symbol, get('newRunMicro').checked) : null;
    get('newRunFee').value = String(c?.fee ?? 0);
    get('newRunContractInfo').textContent = c ? `每点 $${c.pointValue} / 手；${p.symbol === 'XAUUSD' ? '使用现货价格作为黄金期货代理。' : '会话创建后不可切换。'}` : '当前行情使用现货数量，不支持微型合约和每手手续费。';
    get('newRunRange').textContent = p ? `可用范围：${wallTime(p.first).replace('T', ' ')} → ${wallTime(p.last).replace('T', ' ')} ET` : '请先导入行情数据。';
    if (p) get('newRunStart').value = wallTime(p.first);
  };
  select.addEventListener('change', sync);
  get('newRunMicro').addEventListener('change', () => {
    const p = current(), c = p && pfSymbolSupported(p.symbol) ? pfContractFor(p.symbol, get('newRunMicro').checked) : null;
    if (c) { get('newRunFee').value = String(c.fee); get('newRunContractInfo').textContent = `每点 $${c.pointValue} / 手；${p.symbol === 'XAUUSD' ? '使用现货价格作为黄金期货代理。' : '会话创建后不可切换。'}`; }
  });
  const syncMode = () => {
    const continuous = get('newRunMode').value === 'continuous';
    get('newRunHours').hidden = get('newRunMode').value !== 'session';
    get('newRunStartField').hidden = !continuous;
    get('newRunStart').required = continuous;
    get('newRunDayHint').hidden = continuous;
    get('newRunDayHint').textContent = continuous ? '' : get('newRunMode').value === 'session'
      ? '随机抽取一个交易日，在设定的收盘时间结算。' : '随机抽取一个交易日，按纽约时间 09:30–16:00 回放。';
  };
  get('newRunMode').addEventListener('change', syncMode);
  for (const id of ['newRunClose', 'newRunCancel']) get(id).onclick = () => dialog.close();
  dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const p = current(), error = get('newRunError'), submit = get('newRunSubmit');
    error.hidden = true; submit.disabled = true;
    try {
      if (!p) throw new Error('请先导入行情数据');
      const equity = Number(get('newRunCapital').value), fee = Number(get('newRunFee').value);
      if (!(equity > 0) || !Number.isFinite(equity) || !Number.isFinite(fee) || fee < 0) throw new Error('请输入有效的初始资金和手续费');
      const kind = get('newRunMode').value;
      const replayCfg = normalizeReplayCfg(kind === 'session'
        ? { kind, start: get('newRunHourStart').value, end: get('newRunHourEnd').value } : { kind });
      if (replayCfg.kind === 'session' && replayCfg.start >= replayCfg.end) throw new Error('固定时段的结束时间必须晚于开始时间');
      const source = new BarSource(p);
      let ts, replayWindow;
      if (kind !== 'continuous') {
        replayWindow = await randomReplayDay(p, replayCfg, source);
        if (!replayWindow) throw new Error('没有找到覆盖该时段的交易日，请检查行情或缩短时段');
        ts = replayWindow.startTs;
      } else {
        const parts = get('newRunStart').value.split('T'), hm = parts[1]?.split(':').map(Number);
        ts = parts[0] && hm?.length === 2 ? etAt(parts[0], hm[0] * 60 + hm[1]) : null;
        if (!Number.isFinite(ts) || ts < p.first || ts > p.last) throw new Error('回放起点不在行情范围内，或该纽约时间不存在');
        const [bar] = await source.nextBars(ts - 1, 1);
        if (!bar || bar.timestamp !== ts) throw new Error('该时刻没有分钟行情，请选择有数据的时间');
      }
      if (!Number.isFinite(ts)) throw new Error('没有找到可用的回放起点');
      if (!(await source.nextBars(ts, 1))?.length) throw new Error('回放起点之后没有行情，请选择更早的时间');
      const sim = pfSymbolSupported(p.symbol) ? new FuturesTrade({ symbol: p.symbol, micro: get('newRunMicro').checked, fee, equity }) : new TradeSim();
      if (!(sim instanceof FuturesTrade)) sim.equity = equity;
      const store = new SessionStore(), name = get('newRunName').value.trim() || '未命名回测';
      const session = await store.create({ symbol: p.symbol, name, period: '1m', startTs: ts });
      session.profileId = p.id; session.initialCapital = equity; session.replayCfg = replayCfg; session.isolatedDrawings = true; session.cursor = ts;
      if (replayWindow) session.replayWindow = replayWindow;
      session.tags = get('newRunTag').value.trim() ? [get('newRunTag').value.trim()] : [];
      session.account = sim.accountSnapshot();
      session.accountTimeline = { [ts]: sim.accountSnapshot() };
      await store.save(session);
      await kvSet('ui:replay', true);
      globalThis.sessionStorage.setItem('tt:new-backtest', session.id);
      location.assign('index.html');
    } catch (err) { error.textContent = err?.message || String(err); error.hidden = false; submit.disabled = false; }
  });
  sync();
  return { show({ kind, profileId } = {}) {
    if (available.some(profile => profile.id === profileId)) { select.value = profileId; sync(); }
    if (kind) { get('newRunMode').value = normalizeReplayCfg({ kind }).kind; syncMode(); }
    dialog.showModal(); get('newRunName').focus();
  }, dialog };
}
