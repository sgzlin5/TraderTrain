// Isolated native-chart preview. No account or exam state is read or changed.
import { kvGet } from './db.js';
import { LocalVelaProvider } from './localVelaProvider.js';
import { pfSymbolSupported } from './propFirm.js';
import { initI18n, applyDomI18n, t as tr, getLocale } from './i18n.js';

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
    const fmt = ts => new Date(ts).toLocaleString(getLocale());
    status(tr('native.statusRange', { symbol: profile.symbol, id: profile.id, first: fmt(profile.first), last: fmt(profile.last) }));
  } catch (error) {
    workspace?.destroy(); workspace = null;
    status(tr('native.loadFailed', { error: error.message }), true);
  } finally { setBusy(false); }
}

async function startReplay() {
  if (busy || !workspace) return;
  const ts = new Date($('start').value).getTime();
  const profile = profiles.find(p => p.id === $('profile').value);
  if (!Number.isFinite(ts) || !profile || ts < profile.first || ts >= profile.last) {
    status(tr('native.invalidStart'), true); return;
  }
  setBusy(true);
  try {
    await workspace.replay.start({ from: ts });
    if (!workspace.replay.state.active) throw new Error(tr('native.noReplayData'));
    status(tr('native.replayStarted', { time: new Date(workspace.replay.state.cursorTime).toLocaleString(getLocale()) }));
  } catch (error) { status(tr('native.replayStartFailed', { error: error.message }), true); }
  finally { setBusy(false); }
}

async function boot() {
  await initI18n();
  applyDomI18n(document);
  document.title = tr('page.native.title');
  try {
    if (!window.TraderTrainNativeVela?.VelaWorkspace) throw new Error(tr('native.workspaceNotLoaded'));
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
      if (!workspace?.replay.step()) status(tr('native.stepHint'));
      else status(tr('native.replayProgress', { time: new Date(workspace.replay.state.cursorTime).toLocaleString(getLocale()) }));
    };
    $('play').onclick = () => { if (workspace?.replay.state.active) workspace.replay.play(500); else status(tr('native.playHint')); };
    $('pause').onclick = () => workspace?.replay.pause();
    $('stop').onclick = () => { workspace?.replay.stop(); status(tr('native.replayStopped')); };
    if (!profiles.length) { status(tr('native.noProfiles')); return; }
    await selectProfile(profiles[0].id);
  } catch (error) { status(tr('native.readFailed', { error: error.message }), true); }
}

window.addEventListener('beforeunload', () => workspace?.destroy());
boot();
