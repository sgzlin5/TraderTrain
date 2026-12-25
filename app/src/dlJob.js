import { t as tr } from './i18n.js';
// /api/job* 的唯一客户端。
// 补数据的五条路径（首次下载 / 续传 / 中间缺口扫描 / 启动自动补洞 / 断线追赶）
// 只该说「要哪个标的、哪个区间、哪种数据源」；拼 URL、轮询、取 CSV、取消任务都归这里。
// 对应 tools/serve.py 的 /api/job、/api/job/<id>、/api/job/<id>/csv。

/** 进度文本里的单位：加密按「月」切，外汇/贵金属按「天」切 */
export const jobUnitOf = (source) => (source === 'binance' ? tr('dlJob.unit.months') : tr('dlJob.unit.days'));

/** 建任务 → { id, total, source, ... }，失败抛错（带服务端给的 error） */
export async function startJob({ symbol, source, tf = 'M1', from, to, price }) {
  const res = await fetch('/api/job', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ symbol, source, tf, from, to, price })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** 查一次进度 → { state, done, total, bars, skipped, error } */
export async function pollJob(id) {
  const res = await fetch(`/api/job/${encodeURIComponent(id)}`, { cache: 'no-store' });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j;
}

/** 取任务产出的 CSV 文本（任务必须已经 done） */
export async function fetchJobCsv(id) {
  const res = await fetch(`/api/job/${encodeURIComponent(id)}/csv`, { cache: 'no-store' });
  if (!res.ok) throw new Error(tr('dlJob.err.csvFailed', { status: res.status }));
  return res.text();
}

/** 尽力取消/清理任务；失败不抛（调用方多在 finally/超时路径上） */
export async function cancelJob(id) {
  if (!id) return;
  try { await fetch(`/api/job/${encodeURIComponent(id)}`, { method: 'DELETE' }); } catch {}
}
