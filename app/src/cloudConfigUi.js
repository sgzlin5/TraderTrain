import { t } from './i18n.js';

const ERROR_KEYS = {
  invalid_host: 'server.invalidHost',
  invalid_port: 'server.invalidPort',
  save_failed: 'server.saveFailed',
};

function showMessage(el, text, tone = '') {
  if (!el) return;
  const base = String(el.className || '').replace(/\s+(error|ok)\b/g, '').trim();
  el.textContent = text || '';
  el.className = base + (tone ? ` ${tone}` : '');
  el.hidden = !text;
}

function showStatus(el, config) {
  if (!el) return;
  el.textContent = config.configured
    ? t('server.current', { host: config.host || '', port: config.port || '' })
    : t('server.notConfigured');
}

async function readJson(response) {
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  return data;
}

export function wireCloudConfig({ formId, hostId, portId, messageId, statusId = null, buttonId = null, onSaved = null }) {
  const form = document.getElementById(formId);
  const host = document.getElementById(hostId);
  const port = document.getElementById(portId);
  const message = document.getElementById(messageId);
  const status = statusId ? document.getElementById(statusId) : null;
  const button = buttonId ? document.getElementById(buttonId) : null;
  if (!form || !host || !port) return null;

  async function load() {
    try {
      const response = await fetch('/api/cloud/config', { cache: 'no-store' });
      const data = await readJson(response);
      if (!response.ok || !data.ok) throw new Error(data.message || `HTTP ${response.status}`);
      if (data.configured) {
        if (!host.value) host.value = data.host || '';
        if (!port.value) port.value = data.port != null ? String(data.port) : '';
      }
      showStatus(status, data);
    } catch {
      showStatus(status, { configured: false });
      if (status) status.textContent = t('server.readFailed');
    }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const hostValue = host.value.trim();
    const portValue = port.value.trim();
    if (!hostValue || !portValue) {
      showMessage(message, t('server.required'), 'error');
      return;
    }
    if (!/^\d+$/.test(portValue) || Number(portValue) < 1 || Number(portValue) > 65535) {
      showMessage(message, t('server.invalidPort'), 'error');
      return;
    }
    if (button) button.disabled = true;
    showMessage(message, t('server.saving'));
    try {
      const response = await fetch('/api/cloud/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ host: hostValue, port: Number(portValue) }),
      });
      const data = await readJson(response);
      if (!response.ok || !data.ok) {
        const err = new Error(data.message || t('server.saveFailed'));
        err.code = data.error;
        throw err;
      }
      host.value = data.host || hostValue;
      port.value = data.port != null ? String(data.port) : portValue;
      showStatus(status, data);
      showMessage(message, t('server.saved'), 'ok');
      onSaved?.(data);
    } catch (error) {
      const key = ERROR_KEYS[error.code];
      showMessage(message, key ? t(key) : (error.message || t('server.saveFailed')), 'error');
    } finally {
      if (button) button.disabled = false;
    }
  });

  void load();
  return {
    reload: load,
    elements: { form, host, port, message, status, button },
  };
}
