const labels = {
  unknown: '等待服务器检测',
  healthy: '服务器已连接',
  unreachable: '服务器连接失败',
  degraded: '服务器暂不可用',
  offline: '纯离线模式',
  unconfigured: '服务器未配置',
};

export function watchCloudHealth(element) {
  if (!element) return;
  async function refresh() {
    try {
      const response = await fetch('/api/cloud/health', { cache: 'no-store' });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error('health');
      element.textContent = labels[data.status] || labels.unknown;
      if (data.status === 'healthy' && Number.isFinite(data.latencyMs)) {
        element.textContent += ` · ${data.latencyMs} ms`;
      }
      const route = data.route === 'direct' ? '直连' : data.route === 'system-proxy' ? '系统代理' : '';
      element.title = [route, data.error, data.checkedAt && new Date(data.checkedAt * 1000).toLocaleString()].filter(Boolean).join(' · ');
    } catch {
      element.textContent = '无法读取服务器状态';
      element.title = '';
    }
    // 只查询本机缓存，避免从每个页面重复请求云端。
    if (element.isConnected) setTimeout(refresh, 5000);
  }
  void refresh();
}
