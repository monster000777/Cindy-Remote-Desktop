import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { utilityProcess } from 'electron';
import WebSocket from 'ws';
import { FRAME_LIMIT, relayId } from './relay-gateway.mjs';

export async function startLocalRelay({ request, ended, lost }) {
  const deviceKey = randomBytes(32).toString('base64url');
  const accessCode = randomBytes(32).toString('base64url');
  const worker = utilityProcess.fork(fileURLToPath(new URL('./relay-worker.mjs', import.meta.url)));
  let signal, frames, registration, heartbeat;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(heartbeat);
    registration?.finish(false);
    signal?.terminate();
    frames?.terminate();
    worker.kill();
  }
  function disconnected() {
    if (closed) return;
    close();
    lost();
  }
  function refreshHeartbeat() {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(disconnected, 15_000);
  }
  worker.once('exit', disconnected);
  async function connect(address, path) {
    const socket = new WebSocket(address + path, { headers: { Authorization: 'Bearer ' + deviceKey }, handshakeTimeout: 3000 });
    socket.on('error', disconnected);
    socket.on('close', disconnected);
    await once(socket, 'open', { signal: AbortSignal.timeout(4000) });
    return socket;
  }
  function send(message) {
    if (signal?.readyState !== WebSocket.OPEN) return false;
    signal.send(JSON.stringify(message));
    return true;
  }
  try {
    const ready = once(worker, 'message', { signal: AbortSignal.timeout(5000) });
    worker.postMessage({ deviceKey, accessCode });
    const [origin] = await ready;
    if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)) throw Error('Unexpected local relay origin');
    const address = origin.replace('http:', 'ws:');
    signal = await connect(address, '/device');
    signal.on('ping', refreshHeartbeat);
    refreshHeartbeat();
    signal.on('message', (value) => {
      let message;
      try { message = JSON.parse(value); } catch { return disconnected(); }
      if (message?.type === 'registered' && registration?.token === message.token) return registration.finish(true);
      if (message?.type === 'request' && relayId(message.id) && relayId(message.token)) request(message);
      if (message?.type === 'end' && relayId(message.id)) ended(message.id);
    });
    frames = await connect(address, '/device-frames');
    if (closed) throw Error('Local relay disconnected while opening');
    return {
      origin, accessCode, close, send,
      publish(token) {
        registration?.finish(false);
        return new Promise((resolve) => {
          const timer = setTimeout(() => finish(false), 2000);
          function finish(success) { clearTimeout(timer); registration = null; resolve(success); }
          registration = { token, finish };
          if (!send({ type: 'invite', token })) finish(false);
        });
      },
      frame(id, jpeg) {
        if (frames.readyState !== WebSocket.OPEN || frames.bufferedAmount || !(jpeg instanceof ArrayBuffer) || jpeg.byteLength > FRAME_LIMIT) return;
        frames.send(Buffer.concat([Buffer.from(id), Buffer.from(jpeg)]), { binary: true });
      },
    };
  } catch (error) { close(); throw error; }
}
