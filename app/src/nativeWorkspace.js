// Isolated native-chart preview. No account or exam state is read or changed.
import { kvGet } from './db.js';
import { LocalVelaProvider } from './localVelaProvider.js';
import { pfSymbolSupported } from './propFirm.js';

const $ = id => document.getElementById(id);
const buttons = ['startReplay', 'backtestStep', 'play', 'pause', 'stop'];
let workspace = null, profiles = [], busy = false;

function status(message, error = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
}

function setBusy(value) {
  busy = value;
  $('profile').disabled = value || !profiles.length;
  $('start').disabled = value || !workspace;
  for (const id of buttons) $(id).disabled = value || !workspace;
}

function localInput(timestamp) {
  const date = new Date(timestamp);
  const z = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${z(date.getMonth() + 1)}-${z(date.getDate())}T${z(date.getHours())}:${z(date.getMinutes())}`;
}

async function selectProfile(id) {
  if (busy) return;
  const profile = profiles.find(p => p.id === id);
  if (!profile) return;
  setBusy(true);
  try {
    workspace?.destroy(); workspace = null;
    const provider = new LocalVelaProvider([profile]);
    workspace = new window.TraderTrainNativeVela.VelaWorkspace('#nativeChart', {
      layout: false, symbol: profile.id, timeframe: '1', bars: 5000,
      providers: { local: () => provider }, theme: 'dark', live: false, persist: false
    });
    await workspace.chart.ready();
    $('start').value = localInput(profile.first);
    status(`${profile.symbol} · ${profile.id} · 数据时间 ${new Date(profile.first).toLocaleString()} 至 ${new Date(profile.last).toLocaleString()}`);
  } catch (error) {
    workspace?.destroy(); workspace = null;
    status(`图表加载失败：${error.message}`, true);
  } finally { setBusy(false); }
}

async function startReplay() {
  if (busy || !workspace) return;
  const ts = new Date($('start').value).getTime();
  const profile = profiles.find(p => p.id === $('profile').value);
  if (!Number.isFinite(ts) || !profile || ts < profile.first || ts >= profile.last) {
    status('请选择数据范围内且早于最后一根的起点。', true); return;
  }
  setBusy(true);
  try {
    await workspace.replay.start({ from: ts });
    if (!workspace.replay.state.active) throw new Error('该位置之后没有可回放行情');
    status(`回放已开始：${new Date(workspace.replay.state.cursorTime).toLocaleString()}`);
  } catch (error) { status(`无法开始回放：${error.message}`, true); }
  finally { setBusy(false); }
}

async function boot() {
  try {
    if (!window.TraderTrainNativeVela?.VelaWorkspace) throw new Error('原生图表组件未加载');
    const saved = await kvGet('profiles');
    profiles = (Array.isArray(saved) ? saved : []).filter(p => p?.id && pfSymbolSupported(p.symbol) && Number.isFinite(p.first) && Number.isFinite(p.last));
    const select = $('profile');
    for (const profile of profiles) {
      const option = document.createElement('option'); option.value = profile.id;
      option.textContent = `${profile.symbol} · ${profile.id}`; select.appendChild(option);
    }
    select.onchange = () => selectProfile(select.value);
    $('startReplay').onclick = startReplay;
    $('backtestStep').onclick = () => {
      if (!workspace?.replay.step()) status('请先开始回放，或已到数据末尾。');
      else status(`回放进度：${new Date(workspace.replay.state.cursorTime).toLocaleString()}`);
    };
    $('play').onclick = () => { if (workspace?.replay.state.active) workspace.replay.play(500); else status('请先开始回放。'); };
    $('pause').onclick = () => workspace?.replay.pause();
    $('stop').onclick = () => { workspace?.replay.stop(); status('已退出回放。'); };
    if (!profiles.length) { status('没有本地行情。请先返回交易台导入数据。'); return; }
    await selectProfile(profiles[0].id);
  } catch (error) { status(`读取本地数据失败：${error.message}`, true); }
}

window.addEventListener('beforeunload', () => workspace?.destroy());
boot();
