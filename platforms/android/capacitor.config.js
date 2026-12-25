'use strict';

// Capacitor 配置入口（优先级高于 capacitor.config.json）。
// 默认与 capacitor.config.json 一致：使用打包进 APK 的本地 www/ 资产。
// 设置 OPENDOCS_SERVER（例如 http://<server-host>:18100）时，Capacitor 从该远程 OpenDocs
// 服务端加载入口（server.url），LAN http 开发调试时同时开启 cleartext 与同源导航许可。
const base = require('./capacitor.config.json');

function normalizeRemoteServer(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`[capacitor.config] 无效的 OPENDOCS_SERVER: ${text}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('[capacitor.config] OPENDOCS_SERVER 仅支持 http/https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('[capacitor.config] OPENDOCS_SERVER 不允许内嵌凭据');
  }
  return parsed;
}

const extConfig = {
  ...base,
  server: { ...(base.server || {}) },
};

const remoteRaw = process.env.OPENDOCS_SERVER;
if (typeof remoteRaw === 'string' && remoteRaw.trim() !== '') {
  const remote = normalizeRemoteServer(remoteRaw);
  const serialized = remote.toString().replace(/\/+$/, '');
  extConfig.server.url = `${serialized}/`;
  extConfig.server.cleartext = remote.protocol === 'http:';
  extConfig.server.allowNavigation = [remote.hostname];
}

module.exports = extConfig;
