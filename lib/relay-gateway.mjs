import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

export const FRAME_LIMIT = 512 * 1024;
export const relayId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const identifier = () => randomBytes(32).toString('base64url');
const equal = (value, expected) => typeof value === 'string' && Buffer.byteLength(value) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
const assets = new Map([['/', ['relay-viewer.html', 'text/html']], ['/relay-viewer.js', ['relay-viewer.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
const send = (socket, value) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};

export async function startRelayGateway({ deviceKey, accessCode, now = Date.now }) {
  if (!relayId(deviceKey) || !relayId(accessCode) || deviceKey === accessCode) throw Error('Invalid relay credentials');
  const signal = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const media = new WebSocketServer({ noServer: true, maxPayload: FRAME_LIMIT + 43 });
  let origin, host, outgoing, invite, active;

  function finish(notifyHost = true) {
    const session = active;
    active = null;
    if (!session) return;
    if (notifyHost) send(host, { type: 'end', id: session.id });
    send(session.viewer, { type: 'ended' });
    session.viewer.close();
    session.frames?.close();
  }

  function expire() {
    if (invite && now() >= invite.until) invite = null;
    if (active && now() >= Math.min(active.until, active.mediaUntil ?? Infinity)) finish();
  }

  const server = createServer((request, response) => {
    if (request.headers.host !== new URL(origin).host) return response.writeHead(421).end();
    const asset = request.method === 'GET' && assets.get(request.url);
    if (!asset) return response.writeHead(404).end();
    const [file, mime] = asset;
    response.writeHead(200, {
      'Content-Type': mime + '; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src " + origin.replace('http:', 'ws:') + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    }).end(readFileSync(new URL('../ui/' + file, import.meta.url)));
  });

  server.on('upgrade', (request, socket, head) => {
    const path = request.url;
    if (request.headers.host !== new URL(origin).host || signal.clients.size + media.clients.size >= 12) return socket.destroy();
    if (path === '/device' || path === '/device-frames') {
      if (request.headers.origin || !equal(request.headers.authorization, 'Bearer ' + deviceKey) ||
          (path === '/device' ? host : !host || outgoing)) return socket.destroy();
    } else if (!['/signal', '/frames'].includes(path) || request.headers.origin !== origin) return socket.destroy();
    const group = path.endsWith('frames') ? media : signal;
    group.handleUpgrade(request, socket, head, (peer) => attach(peer, path));
  });

  function attach(peer, path) {
    let authenticated = path.startsWith('/device');
    let alive = true;
    const authTimeout = setTimeout(() => { if (!authenticated) peer.terminate(); }, 4000);
    const heartbeat = setInterval(() => {
      if (!alive) return peer.terminate();
      alive = false;
      peer.ping();
    }, 5000);
    if (path === '/device') host = peer;
    if (path === '/device-frames') outgoing = peer;
    peer.on('pong', () => { alive = true; });
    peer.on('error', () => peer.terminate());
    peer.on('close', () => {
      clearTimeout(authTimeout);
      clearInterval(heartbeat);
      if (peer === host) { host = null; invite = null; outgoing?.terminate(); finish(false); }
      if (peer === outgoing) { outgoing = null; invite = null; finish(); host?.terminate(); }
      if (peer === active?.viewer || peer === active?.frames) finish();
    });

    peer.on('message', (payload, binary) => {
      expire();
      if (path === '/device-frames') {
        const target = active?.frames;
        if (!binary || !target || target.readyState !== WebSocket.OPEN || target.bufferedAmount || payload.length < 47 ||
            payload.subarray(0, 43).toString() !== active.id || now() - active.lastFrame < 250) return;
        const jpeg = payload.subarray(43);
        if (jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg.at(-2) !== 255 || jpeg.at(-1) !== 217) return;
        active.lastFrame = now();
        active.mediaUntil = active.lastFrame + 15_000;
        return target.send(jpeg, { binary: true });
      }
      if (binary || payload.length > 1024) return peer.close();
      let msg;
      try { msg = JSON.parse(payload); } catch { return peer.close(); }
      if (!msg || typeof msg !== 'object') return peer.close();
      if (path === '/device') {
        if (msg.type === 'invite' && relayId(msg.token) && !active && outgoing?.readyState === WebSocket.OPEN) {
          invite = { token: msg.token, until: now() + 120_000 };
          return send(peer, { type: 'registered', token: msg.token });
        }
        if (msg.type === 'cancel' && invite && msg.token === invite.token) invite = null;
        if (!active || msg.id !== active.id) return;
        if (msg.type === 'end') return finish(false);
        if (msg.type === 'approve' && !active.approved) {
          active.approved = true;
          active.until = now() + 1_800_000;
          active.mediaUntil = now() + 15_000;
          send(active.viewer, { type: 'approved', id: active.id });
        }
      } else if (path === '/signal') {
        if (authenticated) return finish();
        if (msg.type !== 'pair' || !host || !invite || active || !equal(msg.code, accessCode) || !equal(msg.token, invite.token)) {
          send(peer, { type: 'denied' });
          return peer.close();
        }
        authenticated = true;
        active = { id: identifier(), viewer: peer, until: now() + 60_000, lastFrame: -Infinity };
        const token = invite.token;
        invite = null;
        send(peer, { type: 'pending' });
        send(host, { type: 'request', id: active.id, token });
      } else {
        if (authenticated || msg.type !== 'frames' || !active?.approved || active.frames || !equal(msg.id, active.id)) return peer.close();
        authenticated = true;
        active.frames = peer;
        send(peer, { type: 'ready' });
      }
    });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + server.address().port;
  const expiry = setInterval(expire, 1000);
  return { origin, close() {
    clearInterval(expiry);
    for (const group of [signal, media]) {
      for (const peer of group.clients) peer.terminate();
      group.close();
    }
    server.closeAllConnections();
    server.close();
  } };
}
