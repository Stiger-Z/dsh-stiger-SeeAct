/**
 * 让 Node 的全局 fetch 信任系统证书库（票 09/10 远程知识源 HTTPS）。
 *
 * Node 自带的 fetch 只认内置 CA 集，不会自动读 Windows 系统信任库；部署方装进系统库的
 * 企业 CA / 反向代理根证书不会生效。Node 22.15 起可用 `tls.getCACertificates` +
 * `tls.setDefaultCACertificates` 在运行时把系统根证书并入默认集，效果等同启动参数
 * `--use-system-ca`（内置运行时为 22.23.2）。
 *
 * 必须在第一次 TLS 握手前调用；重复调用只算一次，不产生额外副作用。
 */
import tls from 'node:tls';

let outcome = null;

export function ensureSystemTrust() {
  if (outcome) return outcome;
  if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') {
    outcome = { applied: false, reason: 'unsupported-node' };
    return outcome;
  }
  try {
    const defaults = tls.getCACertificates('default');
    const system = tls.getCACertificates('system');
    const seen = new Set(defaults);
    const merged = [...defaults];
    for (const cert of system) {
      if (!seen.has(cert)) {
        seen.add(cert);
        merged.push(cert);
      }
    }
    if (merged.length !== defaults.length) tls.setDefaultCACertificates(merged);
    outcome = { applied: true, count: merged.length };
  } catch (error) {
    outcome = { applied: false, reason: String(error?.message ?? error) };
  }
  return outcome;
}
