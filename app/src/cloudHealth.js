import { t as tr } from './i18n.js';

const labels = () => ({
  unknown: tr('cloud.unknown'),
  healthy: tr('cloud.healthy'),
  unreachable: tr('cloud.unreachable'),
  degraded: tr('cloud.degraded'),
  offline: tr('cloud.offline'),
  unconfigured: tr('cloud.unconfigured'),
});

export function watchCloudHealth(element) {
  if (!element) return () => {};
  let stopped = false;
  let timer = null;
  async function refresh() {
    if (stopped) return;
    try {
      const response = await fetch('/api/cloud/health', { cache: 'no-store' });
      const data = await response.json();
      if (stopped) return;
      if (!response.ok || !data.ok) throw new Error('health');
      const L = labels();
      element.textContent = L[data.status] || L.unknown;
      if (data.status === 'healthy' && Number.isFinite(data.latencyMs)) {
        element.textContent += ` · ${data.latencyMs} ms`;
      }
      const route = data.route === 'direct' ? tr('cloud.route.direct') : data.route === 'system-proxy' ? tr('cloud.route.proxy') : '';
      element.title = [route, data.error, data.checkedAt && new Date(data.checkedAt * 1000).toLocaleString()].filter(Boolean).join(' · ');
    } catch {
      if (stopped) return;
      element.textContent = tr('cloud.readFailed');
      element.title = '';
    }
    // 只查询本机缓存，避免从每个页面重复请求云端。
    if (!stopped && element.isConnected) timer = setTimeout(refresh, 5000);
  }
  void refresh();
  return () => {
    stopped = true;
    if (timer != null) clearTimeout(timer);
    timer = null;
  };
}
