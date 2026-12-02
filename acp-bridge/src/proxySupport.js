// Zero-dependency HTTP/HTTPS/WebSocket proxy resolution & CONNECT tunneling for Windows and POSIX.
// Supports environment variables AND automatic Windows Internet Settings registry proxy detection
// so background/scheduled bridge instances work seamlessly with Clash/v2ray/system proxies.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const REG_CACHE_MS = 5000;
let cachedWinProxy = { at: 0, value: null };
const agentCache = new Map();

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local');
}

function normalizeProxyString(raw, protocol = 'https:') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  // Windows ProxyServer may look like "http=127.0.0.1:1080;https=127.0.0.1:1080"
  if (candidate.includes('=')) {
    const parts = Object.fromEntries(
      candidate
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const eq = p.indexOf('=');
          return eq > 0 ? [p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim()] : ['', p];
        }),
    );
    candidate = protocol === 'http:' ? (parts.http || parts.https || parts.socks || '') : (parts.https || parts.http || parts.socks || '');
  }
  if (!candidate) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`;
  try {
    const u = new URL(candidate);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (now - cachedWinProxy.at < REG_CACHE_MS) return cachedWinProxy.value;
  let result = null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (enabled && parseInt(enabled[1], 16) === 1 && server?.[1]?.trim()) {
      result = server[1].trim();
    }
  } catch {
    result = null;
  }
  cachedWinProxy = { at: now, value: result };
  return result;
}

export function resolveProxyUrl(targetUrl, config = {}) {
  let target;
  try {
    target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return null;
  }
  if (isLoopbackHost(target.hostname)) return null;

  const proto = target.protocol === 'wss:' ? 'https:' : target.protocol === 'ws:' ? 'http:' : target.protocol;
  const envCandidate =
    config.proxyUrl ||
    process.env.AGY_NEON_BRIDGE_PROXY ||
    (proto === 'https:'
      ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy)
      : (process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy));

  if (envCandidate) {
    return normalizeProxyString(envCandidate, proto);
  }
  const winProxy = readWindowsSystemProxy();
  return winProxy ? normalizeProxyString(winProxy, proto) : null;
}

class HttpConnectHttpsAgent extends https.Agent {
  constructor(proxyUrl) {
    super({ keepAlive: false });
    this.proxy = new URL(proxyUrl);
  }

  createConnection(options, callback) {
    const targetHost = options.host || options.hostname;
    const targetPort = Number(options.port) || 443;
    const proxyHeaders = { Host: `${targetHost}:${targetPort}` };
    if (this.proxy.username || this.proxy.password) {
      const auth = Buffer.from(`${decodeURIComponent(this.proxy.username)}:${decodeURIComponent(this.proxy.password)}`).toString('base64');
      proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const req = (this.proxy.protocol === 'https:' ? https : http).request({
      host: this.proxy.hostname,
      port: Number(this.proxy.port) || (this.proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: proxyHeaders,
      timeout: 15000,
    });

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      callback(err);
    };

    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT ${targetHost}:${targetPort} failed with HTTP ${res.statusCode}`));
        return;
      }
      if (head?.length) socket.unshift(head);
      const tlsSocket = tls.connect({
        socket,
        servername: options.servername || targetHost,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket.once('error', fail);
      settled = true;
      callback(null, tlsSocket);
    });
    req.once('timeout', () => {
      req.destroy(new Error(`Proxy CONNECT ${targetHost}:${targetPort} timed out`));
    });
    req.once('error', fail);
    req.end();
  }
}

export function getHttpsProxyAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  let agent = agentCache.get(proxyUrl);
  if (!agent) {
    agent = new HttpConnectHttpsAgent(proxyUrl);
    agentCache.set(proxyUrl, agent);
  }
  return agent;
}

export function wsAgentForTarget(targetUrl, config = {}) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const proxyUrl = resolveProxyUrl(target, config);
  if (!proxyUrl) return undefined;
  if (target.protocol === 'wss:' || target.protocol === 'https:') {
    return getHttpsProxyAgent(proxyUrl);
  }
  return undefined;
}

export function decodeHttpPayload(buffer, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer;
  if (enc === 'gzip') return zlib.gunzipSync(buffer);
  if (enc === 'br') return zlib.brotliDecompressSync(buffer);
  if (enc === 'deflate') return zlib.inflateSync(buffer);
  if (enc === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(buffer);
  return buffer;
}

export function upstreamRequest(targetUrl, { method = 'GET', headers = {}, body = null, signal = null, timeoutMs = 0 } = {}, config = {}) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  const proxyUrl = resolveProxyUrl(target, config);

  return new Promise((resolve, reject) => {
    let req;
    const reqHeaders = { ...headers };

    if (target.protocol === 'https:') {
      req = https.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers: reqHeaders,
        agent: proxyUrl ? getHttpsProxyAgent(proxyUrl) : undefined,
      });
    } else if (proxyUrl) {
      const proxy = new URL(proxyUrl);
      reqHeaders.host = target.host;
      req = http.request({
        hostname: proxy.hostname,
        port: Number(proxy.port) || 80,
        path: target.toString(),
        method,
        headers: reqHeaders,
      });
    } else {
      req = http.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method,
        headers: reqHeaders,
      });
    }

    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => req.destroy(new Error(`Upstream request timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    }

    const onAbort = () => req.destroy(new Error('Client closed request'));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return reject(new Error('Client closed request'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    req.once('response', (res) => {
      cleanup();
      resolve({ statusCode: res.statusCode || 502, headers: res.headers, stream: res });
    });
    req.once('error', (err) => {
      cleanup();
      reject(err);
    });

    if (body !== null && body !== undefined && !['GET', 'HEAD'].includes(method.toUpperCase())) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

export function upstreamFetchJson(targetUrl, { headers = {}, timeoutMs = 8000 } = {}, config = {}) {
  return upstreamRequest(targetUrl, { method: 'GET', headers, timeoutMs }, config).then(
    ({ statusCode, headers: resHeaders, stream }) =>
      new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', () => {
          try {
            const decoded = decodeHttpPayload(Buffer.concat(chunks), resHeaders['content-encoding']);
            const text = decoded.toString('utf8');
            const json = statusCode >= 200 && statusCode < 300 ? JSON.parse(text) : null;
            resolve({ ok: statusCode >= 200 && statusCode < 300, status: statusCode, headers: resHeaders, json, text });
          } catch (err) {
            reject(err);
          }
        });
        stream.on('error', reject);
      }),
  );
}
