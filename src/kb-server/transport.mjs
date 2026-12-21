/**
 * transport.mjs —— 管理接口的传输来源判定（票 14）。
 *
 * 只做纯解析与匹配：
 *   · IP 地址归一（IPv4、IPv6、IPv4-mapped IPv6 统一成字节）；
 *   · 可信代理条目（单 IP / CIDR）校验与匹配；
 *   · 可信代理 socket 送来的 X-Forwarded-For / X-Forwarded-Proto 解析。
 *
 * 传输边界不在这里做（见 admin-http.mjs 的 checkTransport）：
 * 这里只回答「实际来源是哪个地址、代理说协议是什么」，拿不到 socket / 配置时一律不信任。
 */
import net from 'node:net';

const str = (value) => String(value ?? '').trim();
const V4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(text) {
  const match = V4_RE.exec(text);
  if (!match) return null;
  const bytes = match.slice(1).map((part) => Number(part));
  return bytes.every((part) => part <= 255) ? bytes : null;
}

function parseIpv6(text) {
  let value = String(text ?? '').trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value) return null;
  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4(value.slice(lastColon + 1));
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }
  if (net.isIP(value) !== 6) return null;
  const pieces = value.split('::');
  if (pieces.length > 2) return null;
  let groups;
  if (pieces.length === 1) {
    groups = pieces[0].split(':');
    if (groups.length !== 8) return null;
  } else {
    const left = pieces[0] ? pieces[0].split(':') : [];
    const right = pieces[1] ? pieces[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    groups = [...left, ...Array(fill).fill('0'), ...right];
  }
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value16 = parseInt(group, 16);
    bytes.push((value16 >> 8) & 0xff, value16 & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

/** 解析一个 IP 地址；IPv4-mapped IPv6 归一成 IPv4。返回 null 表示不是合法 IP。 */
export function parseIp(address) {
  let text = str(address);
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const v4 = parseIpv4(text);
  if (v4) return { version: 4, bytes: v4 };
  const v6 = parseIpv6(text);
  if (!v6) return null;
  const mapped = v6.slice(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff;
  if (mapped) return { version: 4, bytes: v6.slice(12) };
  return { version: 6, bytes: v6 };
}

/** 归一后的地址文本：IPv4-mapped 变 IPv4，IPv6 统一小写。非法地址返回空串。 */
export function normalizeIp(address) {
  const parsed = parseIp(address);
  if (!parsed) return '';
  if (parsed.version === 4) return parsed.bytes.join('.');
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((parsed.bytes[i] << 8) | parsed.bytes[i + 1]).toString(16));
  return compressIpv6(groups).toLowerCase();
}

function compressIpv6(groups) {
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== '0') { i += 1; continue; }
    let end = i;
    while (end < 8 && groups[end] === '0') end += 1;
    if (end - i > bestLength) { bestStart = i; bestLength = end - i; }
    i = end;
  }
  const head = groups.slice(0, bestStart < 0 ? 8 : bestStart).join(':');
  const tail = bestStart < 0 ? '' : groups.slice(bestStart + bestLength).join(':');
  if (bestStart < 0) return groups.join(':');
  return `${head}::${tail}`;
}

export function isLoopbackIp(address) {
  const parsed = parseIp(address);
  if (!parsed) return false;
  if (parsed.version === 4) return parsed.bytes[0] === 127;
  return parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
}

/** 解析可信代理条目（单 IP 或 CIDR）。非法返回 null。 */
export function parseProxyEntry(entry) {
  const text = str(entry);
  if (!text) return null;
  const slash = text.indexOf('/');
  const address = slash >= 0 ? text.slice(0, slash) : text;
  const prefixText = slash >= 0 ? text.slice(slash + 1) : '';
  const parsed = parseIp(address);
  if (!parsed) return null;
  const max = parsed.version === 4 ? 32 : 128;
  let prefix = max;
  if (slash >= 0) {
    if (!/^\d{1,3}$/.test(prefixText)) return null;
    prefix = Number(prefixText);
    if (prefix < 0 || prefix > max) return null;
  }
  return { version: parsed.version, bytes: parsed.bytes, prefix };
}

function inPrefix(parsed, entry) {
  if (parsed.version !== entry.version) return false;
  const fullBytes = Math.floor(entry.prefix / 8);
  for (let i = 0; i < fullBytes; i += 1) {
    if (parsed.bytes[i] !== entry.bytes[i]) return false;
  }
  const rest = entry.prefix % 8;
  if (rest) {
    const mask = (0xff << (8 - rest)) & 0xff;
    if ((parsed.bytes[fullBytes] & mask) !== (entry.bytes[fullBytes] & mask)) return false;
  }
  return true;
}

/** 只保留合法条目，供运行时对坏配置 fail-closed（坏条目忽略，不信任）。 */
export function normalizeTrustedProxies(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const text = str(item);
    if (!text || !parseProxyEntry(text)) continue;
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

/** 严格校验配置 / 命令行传入的可信代理列表，非法项抛错给调用方。 */
export function validateTrustedProxies(list) {
  if (!Array.isArray(list)) throw new Error('trustedProxies 要是 IP 或 CIDR 的数组');
  return list.map((item) => {
    const text = str(item);
    if (!text || !parseProxyEntry(text)) {
      throw new Error(`trustedProxies 里有不合法的 IP 或 CIDR：${JSON.stringify(item)}`);
    }
    return text;
  });
}

export function isTrustedProxy(address, trustedProxies) {
  const parsed = parseIp(address);
  if (!parsed) return false;
  for (const item of Array.isArray(trustedProxies) ? trustedProxies : []) {
    const entry = parseProxyEntry(item);
    if (entry && inPrefix(parsed, entry)) return true;
  }
  return false;
}

function headerText(value) {
  return Array.isArray(value) ? value.join(',') : String(value ?? '');
}

/**
 * 解析可信代理 socket 送来的转发头。
 *
 * 只有 socket 是可信代理时才调用；调用方负责「不可信 socket 的转发头忽略」。
 * 转发头存在但为空、含空跳、非 IP、含端口、X-Forwarded-Proto 不是 http/https 都返回 error，
 * 由调用方 fail-closed（400 KB_ADMIN_BAD_FORWARDED）。
 */
export function resolveForwarded(req, socketAddress, trustedProxies) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const has = (name) => Object.prototype.hasOwnProperty.call(headers, name);
  const chain = [];
  if (has('x-forwarded-for')) {
    const raw = headerText(headers['x-forwarded-for']);
    if (!raw.trim()) return { error: 'x-forwarded-for 为空' };
    for (const part of raw.split(',')) {
      const token = part.trim();
      if (!token) return { error: 'x-forwarded-for 含空跳' };
      if (!parseIp(token)) return { error: `x-forwarded-for 含不合法地址：${token}` };
      chain.push(normalizeIp(token));
    }
  }
  let proto = '';
  if (has('x-forwarded-proto')) {
    const raw = headerText(headers['x-forwarded-proto']);
    if (!raw.trim()) return { error: 'x-forwarded-proto 为空' };
    const parts = raw.split(',').map((part) => part.trim().toLowerCase());
    if (parts.some((part) => part !== 'http' && part !== 'https')) {
      return { error: 'x-forwarded-proto 不是 http/https' };
    }
    proto = parts[parts.length - 1];
  }
  const socket = normalizeIp(socketAddress);
  const full = [...chain, socket];
  let index = full.length - 1;
  while (index >= 0 && isTrustedProxy(full[index], trustedProxies)) index -= 1;
  const address = index >= 0 ? full[index] : full[0];
  return { address, proto, error: '' };
}
