import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';

const assets = new Map([['/', ['viewer.html', 'text/html; charset=utf-8']], ['/viewer.js', ['viewer.js', 'text/javascript; charset=utf-8']], ['/style.css', ['style.css', 'text/css; charset=utf-8']]]);

function isPrivateIPv4(address) {
  return isIPv4(address) && /^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address);
}

export function lanAddresses(interfaces = networkInterfaces()) {
  const addresses = new Map();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry.internal && isPrivateIPv4(entry.address) && !addresses.has(entry.address)) addresses.set(entry.address, { address: entry.address, name });
    }
  }
  return [...addresses.values()];
}

export function settings(env) {
  const address = env.REMOTE_LISTEN || '127.0.0.1';
  const port = env.REMOTE_PORT === undefined ? 0 : Number(env.REMOTE_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !isIPv4(address)) throw Error('监听地址或端口无效');
  if (address === '127.0.0.1' && !env.REMOTE_CERT && !env.REMOTE_KEY) return { address, port };
  if ((address !== '127.0.0.1' && !isPrivateIPv4(address)) || !env.REMOTE_CERT || !env.REMOTE_KEY) {
    throw Error('局域网模式仅支持指定的私有 IPv4 地址，且必须配置受信任的 HTTPS 证书和密钥');
  }
  return { address, port, tls: { cert: readFileSync(env.REMOTE_CERT), key: readFileSync(env.REMOTE_KEY), minVersion: 'TLSv1.2' } };
}

export function lanSettings({ address, port } = {}, { cert, key }, addresses = lanAddresses()) {
  if (!addresses.some((entry) => entry.address === address)) throw Error('请选择当前电脑的私有 IPv4 地址');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw Error('请输入 1 到 65535 之间的整数端口');
  if (!cert || !key) throw Error('请选择 HTTPS 证书和私钥');
  let config, certificate;
  try {
    config = settings({ REMOTE_LISTEN: address, REMOTE_PORT: port, REMOTE_CERT: cert, REMOTE_KEY: key });
    certificate = new X509Certificate(config.tls.cert);
  } catch { throw Error('无法读取文件，请确认选择了 PEM 格式的证书和私钥'); }
  if (!certificate.checkIP(address)) throw Error('证书的 IP SAN 不包含所选地址');
  const now = Date.now();
  if (now < Date.parse(certificate.validFrom) || now >= Date.parse(certificate.validTo)) throw Error('证书不在有效期内');
  return config;
}

export const send = (socket, value) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};

export async function startBroker(config, session, { answer, tick }) {
  let origin;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 96_000, perMessageDeflate: false });
  const request = (req, res) => {
    if (req.headers.host !== new URL(origin).host) return res.writeHead(421).end();
    const asset = req.method === 'GET' && assets.get(req.url);
    if (!asset) return res.writeHead(404).end();
    const [file, contentType] = asset;
    return res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src " + origin.replace(/^http/, 'ws') + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    }).end(readFileSync(new URL('../ui/' + file, import.meta.url)));
  };
  const server = config.tls ? createTlsServer(config.tls, request) : createServer(request);
  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/signal' || req.headers.host !== new URL(origin).host || req.headers.origin !== origin ||
        sockets.clients.size >= 4 || session.read().phase !== 'invite') return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (peer) => sockets.emit('connection', peer, req));
  });
  sockets.on('connection', (peer, req) => {
    let alive = true;
    let paired = false;
    let answered = false;
    const startTimeout = setTimeout(() => { if (!paired) peer.terminate(); }, 4_000);
    const heartbeat = setInterval(() => {
      if (!alive) return peer.terminate();
      alive = false;
      peer.ping();
    }, 5_000);
    peer.on('pong', () => { alive = true; });
    peer.on('error', () => peer.terminate());
    peer.once('close', () => { clearTimeout(startTimeout); clearInterval(heartbeat); session.closePeer(peer); });
    peer.on('message', (raw, binary) => {
      let msg;
      try { msg = binary ? null : JSON.parse(raw); } catch { msg = null; }
      if (!paired && msg?.type === 'pair' && session.request(msg.token, peer, req.socket.remoteAddress)) {
        paired = true;
        return send(peer, { type: 'pending' });
      }
      if (!paired || !msg) return peer.close(1008);
      if (msg.type === 'answer' && !answered && session.permits(peer) && typeof msg.sdp === 'string' && msg.sdp.length < 90_000) {
        answered = true;
        return answer(msg.sdp);
      }
      if (msg.type === 'leave') return session.closePeer(peer);
      peer.close(1008);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.address, () => {
      origin = (config.tls ? 'https://' : 'http://') + config.address + ':' + server.address().port;
      resolve();
    });
  });
  const clock = setInterval(() => { session.read(); tick?.(); }, 500);
  return { origin, address: config.address, close() { clearInterval(clock); for (const peer of sockets.clients) peer.terminate(); sockets.close(); server.close(); } };
}
